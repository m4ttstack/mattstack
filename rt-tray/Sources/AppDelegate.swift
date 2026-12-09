import AppKit
import UserNotifications
import ServiceManagement
import Network
import SwiftUI
import MattstackCore

// MARK: - AppDelegate

// `VersionProviding` (a `Sendable` protocol, adopted below) lets `TrayRoutes`
// call `versionInfo()` from its own async route-handling `Task`, off the main
// actor — the only member of this class ever reached off-main, and it only
// reads immutable process-global state (`Bundle.main`, `BundleFlavor`).
// `@unchecked` because the compiler can't see that from the conformance site.
class AppDelegate: NSObject, NSApplicationDelegate, @unchecked Sendable {

    // ── Menu bar ────────────────────────────────────────────────────────────
    private var statusItem: NSStatusItem!

    // ── Daemon communication ────────────────────────────────────────────────
    private let daemonClient = DaemonClient()
    @MainActor private lazy var helpModel = HelpRequestModel(daemon: SupportDaemon())
    @MainActor private lazy var helpWindow = HelpWindow(model: helpModel)
    private var askMenuItems: (ask: NSMenuItem, line: NSMenuItem)?
    private var helpTimer: Timer?
    private let notificationManager = NotificationManager()
    private let daemonLifecycle = DaemonLifecycle()
    private let spawnHealLatch = SpawnHealLatch()
    /// Set when this app serves before its takeover has booted the other
    /// flavor's agents out, or after one that failed; until a takeover
    /// succeeds, their answers are not this app's.
    private var launchTakeover: Task<String?, Never>?

    // ── Polling timers ──────────────────────────────────────────────────────
    private var statusTimer: Timer?
    private var notificationTimer: Timer?

    // ── Process panel ──────────────────────────────────────────────────────
    private var processPopover: NSPopover?
    private var processPopoverPolling: WindowScopedPolling?
    private var processWindow: NSWindow?
    private var processWindowPolling: WindowScopedPolling?
    private var keyboardConflictWindow: NSWindow?

    // ── Worktree panel ─────────────────────────────────────────────────────
    private var worktreeWindow: NSWindow?
    private var worktreePolling: WindowScopedPolling?
    private var triageCounts: TriageCounts?
    /// The item in the menu currently open, retitled in place when the count
    /// query lands after the menu has already been shown.
    private weak var worktreesMenuItem: NSMenuItem?

    // ── State ───────────────────────────────────────────────────────────────
    private var currentHealth: DaemonHealth = .unknown
    /// This process's own start time -- the freshness cutoff for tray-crash.log,
    /// mirroring how lastKnownDaemonStartedAt gates daemon-stderr.log (S029).
    private let appLaunchedAt = Date()
    // `lazy`: constructing it starts Sparkle (when enabled). A translocated
    // or DMG-mounted launch returns before `buildServices()` (the first
    // touch) ever runs, so Sparkle never spins up on a copy that's about to
    // be told to quit. Stub mode counts as a dev build here too -- the
    // placeholder SUPublicEDKey already blocks Sparkle in every build this
    // repo produces, but a future real key must not revive it under the
    // stub-driven UI-test/QA harness.
    lazy var updater = UpdaterController(
        isDevBuild: BundleFlavor.isDevBuild || BundleFlavor.isStubActive,
        isBusy: { UpdatePolicy.setupBusy(windowRunning: SetupSession.isRunning, runInFlight: SetupSession.runInFlight) },
        readAutoUpdate: { @MainActor [weak self] in
            guard let rt = self?.rtClient else { return nil }
            return await AutoUpdateSetting.read(rt)
        },
        daemonBusy: { [daemonClient] in await daemonClient.isBusy() })
    private var updaterObservation: NSKeyValueObservation?

    // ── Setup / Settings / rt ────────────────────────────────────────────────
    private var permissionsService: PermissionsService!
    private var servicesRegistrar: ServicesRegistrar!
    /// Nil in stub mode, which never touches a real launchd job.
    private var deckLifecycle: DeckLifecycle?
    private var needBroker: NeedBroker!
    private var coordinator: SetupCoordinator?
    /// Made on first use, and only where `TestDrive.isAvailable` offers it.
    private var testDrive: TestDriveController?
    private var rtClient: RtClient?
    private var herdrRestart: HerdrRestartModel?
    // `mattstackWindow` holds the controller strongly: `WindowModel.controller`
    // is weak, so an unretained controller deallocates and every show()/open()
    // silently no-ops.
    // fileprivate, not private: `WindowOpenBridge` below reads it across the
    // MainActor hop, and `private` would not reach a sibling top-level type.
    fileprivate var windowModel: WindowModel?
    private var mattstackWindow: MattstackWindowController?
    private var badgePoller: BadgePoller?
    private var hotkey: HotkeyManager?
    /// A `mattstack://join/<code>` event can arrive before `buildServices()`
    /// builds the coordinator (launch-by-link). Stashed here and drained at
    /// the end of `buildServices()`.
    private var pendingJoinCode: String?
    /// A `mattstack://dev-logins/add` event can arrive before `buildServices()`
    /// builds the coordinator (launch-by-link). Stashed here and drained at
    /// the end of `buildServices()`.
    private var pendingDevLoginOrigin: String?
    /// A `mattstack://open/...` or https `*.mattstack` event can arrive
    /// before `buildServices()` constructs `windowModel` (launch-by-link).
    /// Stashed here and drained at the end of `buildServices()`.
    private var pendingOpen: OpenRequest?
    /// Set only by the tray menu's "Quit mattstack" action, immediately
    /// before it calls `NSApp.terminate(nil)`. Every other path to
    /// termination (Cmd-Q, Dock right-click Quit) is intercepted by
    /// `applicationShouldTerminate` and turned into a window close instead.
    private var quitConfirmed = false
    /// Last known "Start at Login" state, refreshed off the main thread.
    private var loginItemEnabled = false
    /// One smd read in flight at a time: a wedged smd blocks each read's
    /// thread, and a read per poll would use up the shared pool.
    @MainActor private var loginReadPending = false
    /// A read asked for while one was pending, run once that one lands so
    /// a toggle mid-read never leaves the pre-toggle state showing.
    @MainActor private var loginReadAgain = false
    @MainActor private var downReadPending = false
    /// Set by `NSWorkspace.willPowerOffNotification`, an independent signal
    /// from the quit AppleEvent's `kAEQuitReason` parameter -- which is
    /// documented as optional, so a genuine shutdown/restart/logout whose
    /// event omits it would otherwise fall through to the window-close
    /// path and visibly block the OS ("app is preventing logout/shutdown").
    /// This backstop trusts the session itself, not just the reason code.
    private var systemSessionEnding = false
    /// Set by `UpdaterController` while Sparkle installs an update. Read
    /// here rather than through `updater`, whose lazy init would start
    /// Sparkle on a copy that is only quitting.
    private var updateInstalling = false

    // MARK: - Lifecycle

    /// Registered ahead of the first event so a `mattstack://join/<code>` link
    /// used to launch the app (not just to activate an already-running one)
    /// still reaches `handleGetURL`.
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSAppleEventManager.shared().setEventHandler(self, andSelector: #selector(handleGetURL(_:with:)),
                                                     forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if DEBUG
        // Test harness only: XCUITest can't toggle the real system appearance,
        // so under stub mode it asks for a scheme via RT_STUB_APPEARANCE instead
        // of -AppleInterfaceStyle, which this app does not otherwise honor.
        if BundleFlavor.isStubActive {
            switch ProcessInfo.processInfo.environment["RT_STUB_APPEARANCE"] {
            case "dark": NSApp.appearance = NSAppearance(named: .darkAqua)
            case "light": NSApp.appearance = NSAppearance(named: .aqua)
            default: break
            }
        }
        #endif
        if LaunchGuard.isTranslocatedOrOnRemovableVolume(bundlePath: Bundle.main.bundlePath) {
            showMoveToApplicationsAlert()
            return
        }
        // The launch event is only current while AppKit is dispatching it, so
        // the origin is read here rather than anywhere downstream.
        let origin = TrayLaunchOrigin.current(notification)
        let myFlavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        let rtOwner = BundleFlavor.isStubActive ? nil : FlavorLaunchState.rtOwner(home: AppHome.current)
        let plan = FlavorLaunch.plan(myFlavor: myFlavor, origin: origin,
                                     otherTrayAlive: FlavorLaunchState.otherTrayAlive, rtOwner: rtOwner,
                                     ownerInstalled: FlavorLaunchState.siblingInstalled())
        TrayLog.info("flavor launch", ["origin": String(describing: origin), "rtOwner": rtOwner ?? "none",
                                       "plan": String(describing: plan)])
        switch plan {
        case .serve: startNormalOperation()
        case .takeOver: takeOver()
        case .standDown(let other):
            retireSelf(body: FlavorStandDownCopy.notificationBody(myFlavor: myFlavor, other: other))
        case .retire(let owner):
            retireSelf(body: FlavorStandDownCopy.retiredBody(myFlavor: myFlavor, owner: owner))
        case .handOff(let owner):
            if let url = TrayLaunchOrigin.launchURL(), !FlavorLaunchState.launchURLs.contains(url) {
                FlavorLaunchState.launchURLs.append(url)
            }
            handOff(owner: owner)
        case .ask(let other): askToTakeOver(other: other)
        }
    }

    /// Everything a serving tray does at launch, once: after a takeover that
    /// had to wait for the other app to let go of the socket, it runs then.
    @MainActor
    private func startNormalOperation() {
        buildServices()
        hotkey = HotkeyManager { [weak self] in Task { @MainActor in self?.windowModel?.toggleVisibility() } }
        HiddenAppWindows.shared.start()
        installMainMenu()
        setupMenuBar()
        setupNotifications()
        setupTrayServer()
        startPolling()
        setupAutoUpdate()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(showProcessPanel),
            name: .showProcessPanel,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(detachProcessPanel),
            name: .detachProcessPanel,
            object: nil
        )
        NotificationCenter.default.addObserver(forName: .showWorktreePanel, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.showWorktreePanel() }
        }

        // Tray menu actions
        NotificationCenter.default.addObserver(
            self, selector: #selector(restartDaemon), name: .rtRestartDaemon, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(loginItemChanged), name: .rtLoginItemChanged, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(showTeamSettings), name: .rtOpenTeamSettings, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(restartDeck(_:)), name: .rtRestartDeck, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(viewDaemonLogs), name: .rtViewDaemonLogs, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(openCrashLog), name: .rtOpenCrashLog, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(checkForUpdates), name: .rtCheckUpdates, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(showKeyboardConflictWindow), name: .showKeyboardConflict, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(showMattstackWindow), name: .showMattstackWindow, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(restartIntoStagedBuild), name: .rtDevRestartIntoStaged, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(devRebuildChanged), name: .rtDevRebuildChanged, object: nil)
        DevBuildWatcher.shared.start()

        // Independent backstop for applicationShouldTerminate: the quit
        // AppleEvent's kAEQuitReason is documented optional, so a real
        // power-off/restart whose event omits it would otherwise fall
        // through to the window-close path and visibly block the OS.
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(handleSystemSessionEnding), name: NSWorkspace.willPowerOffNotification, object: nil)

        // Setup / Settings surfaces, posted by the tray menu and the setup banners:
        // a setup_update click is Setup status, a setup_progress click resumes, both in the one setup window.
        NotificationCenter.default.addObserver(self, selector: #selector(showSetupStatus), name: .rtShowSetupStatus, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(resumeSetup), name: .rtResumeSetup, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(showSettings), name: .rtShowSettings, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(showUninstall), name: .rtShowUninstall, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(showSettingsAccounts), name: .rtShowSettingsAccounts, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(appsChanged), name: .rtAppsChanged, object: nil)

        if LaunchPrompts.asksAtLaunch(setupFinished: SetupSession.isFinished) {
            checkMissionControlConflict()
            autoRegisterLoginItem()
        }

        Task { @MainActor in
            setHealth(.starting)
            var launch: (registration: LaunchRegistration, progress: VersionChangeProgress, identity: String)?
            if BundleFlavor.isStubActive {
                TrayLog.info("stub mode: skipping real service registration and version-change restart")
            } else {
                let lifecycle = daemonLifecycle
                let registration = await servicesRegistrar.registerAllAtLaunch(store: UserDefaults.standard,
                                                                               daemonLabel: lifecycle.label) {
                    await lifecycle.reregisterDaemon(origin: DaemonOrigin.plistChanged)
                }
                let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev"
                let executableModified = try? Bundle.main.executableURL?
                    .resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate
                let identity = LaunchIdentity.current(version: version, executableModified: executableModified)
                let progress = await servicesRegistrar.handleVersionChange(
                    current: identity, store: UserDefaults.standard,
                    registeredThisLaunch: registration.registeredThisLaunch)
                TrayLog.info("version change evaluated", ["change": String(describing: progress.change)])
                launch = (registration, progress, identity)
            }
            await recordAppPath()

            // First-run Setup has no daemon dependency, so it shows before the
            // agent wait below; a genuine first run (daemon not installed yet)
            // would otherwise sit at a blank menu bar for the whole wait.
            coordinator?.showSetupOnLaunch(arguments: CommandLine.arguments)

            if let launch {
                if let takeover = launchTakeover, let failure = await takeover.value {
                    TrayLog.warn("takeover failed; launch records wait for the next launch", ["failure": failure])
                } else {
                    await settleAgentsAfterLaunch(launch.registration, launch.progress, identity: launch.identity)
                }
            } else {
                for _ in 0..<8 {
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    if await daemonClient.isReachable() { break }
                }
            }
            deckLifecycle?.launchSettling = false
            await refreshStatus()
            await drainPendingNotifications()
        }
    }

    @MainActor
    private func settleAgentsAfterLaunch(_ registration: LaunchRegistration, _ progress: VersionChangeProgress,
                                         identity: String) async {
        guard let registrar = servicesRegistrar else { return }
        let lifecycle = daemonLifecycle
        let client = daemonClient
        let flavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        let probes = registrar.launchProbes(
            daemonLabel: lifecycle.label,
            daemonAnswers: { await client.answers(asFlavor: flavor) },
            healAgent: { label in
                await SpawnHealRoute.heal(label: label, daemonLabel: lifecycle.label,
                                          reregisterDaemon: { await lifecycle.reregisterDaemon(origin: $0) },
                                          runGated: { await lifecycle.runGated(origin: $0, $1) },
                                          reregisterAgent: { await registrar.reregisterAgent(label: $0) })
            })
        let report = await registrar.settleLaunch(probes, latch: spawnHealLatch)
        registrar.recordAfterSettle(LaunchRecording.plan(registration: registration, progress: progress, report: report),
                                    progress: progress, current: identity, store: UserDefaults.standard)
        Task { @MainActor [weak self] in
            await self?.runSetupUpdateAfterLaunch()
            await self?.runHerdrStartAfterLaunch()
            // The update run above may just have installed a newer herdr, so a check made before it is out of date.
            await self?.checkHerdrServers(evenIfRecent: true)
        }
        if LaunchRecording.restartsServedApps(progress: progress, report: report,
                                              deckLabel: registrar.deckLabel(daemonLabel: lifecycle.label)) {
            // Off the launch Task, which holds the first refreshStatus: the
            // sweep wait alone can take a minute.
            Task { @MainActor [weak self] in
                self?.deckLifecycle?.servedAppsRestarting = true
                await registrar.restartServedApps()
                self?.deckLifecycle?.servedAppsRestarting = false
            }
        }
    }

    // MARK: - Flavor takeover and stand-down

    /// Opened by hand: this app takes the Mac. With nothing else on the socket
    /// it serves at once and the takeover clears the other app's leftovers
    /// behind it; with the other app's tray live, serving waits until the
    /// takeover has retired and quit it.
    @MainActor
    private func takeOver() {
        FlavorLaunchState.takingOver = true
        guard FlavorLaunchState.otherTrayAlive != nil else {
            let takeover = Task { @MainActor in await runTakeover() }
            launchTakeover = takeover
            startNormalOperation()
            Task { @MainActor in
                if let failure = await takeover.value { reportTakeoverFailure(failure, fatal: false) }
            }
            return
        }
        let myFlavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        Task { @MainActor in
            if let failure = await runTakeover() {
                // Never evict on a failed takeover: take the socket only if
                // the other app already let it go.
                FlavorLaunchState.takingOver = false
                let claimed = TrayServer.claimSocket() == .claimed
                switch FlavorLaunch.afterFailedTakeover(socketClaimed: claimed) {
                case .serveAndReport:
                    launchTakeover = Task { failure }
                    startNormalOperation()
                    reportTakeoverFailure(failure, fatal: false)
                case .quitAndReport:
                    reportTakeoverFailure(failure, fatal: true)
                }
                return
            }
            var claim = TrayServer.claimSocket()
            var retried = false
            while true {
                let holder: String
                let holderRetired: Bool
                switch claim {
                case .heldByStuckHolder(let flavor): holder = flavor; holderRetired = true
                case .heldByPeer(let flavor): holder = flavor; holderRetired = false
                case .claimed: holder = "unknown"; holderRetired = false
                }
                switch FlavorLaunch.afterTakeover(socketClaimed: claim == .claimed, holderRetired: holderRetired,
                                                  evictionRetried: retried) {
                case .serve:
                    startNormalOperation()
                    return
                case .retryEviction:
                    retried = true
                    claim = TrayServer.claimSocket()
                case .quitAndReport:
                    reportTakeoverFailure(FlavorStandDownCopy.peerHolderBody(holderFlavor: holder, myFlavor: myFlavor),
                                          fatal: true)
                    return
                case .serveOverStuckHolder:
                    TrayLog.warn("serving over a holder that would not quit", ["holder": holder])
                    startNormalOperation()
                    reportTakeoverFailure(FlavorStandDownCopy.stuckHolderBody(holderFlavor: holder, myFlavor: myFlavor),
                                          fatal: false)
                    return
                }
            }
        }
    }

    /// `rt flavor takeover <mine>`: retires and quits the other app, boots
    /// out its jobs, and points ~/.local/bin/rt here. Nil on success, else
    /// the copy to show.
    @MainActor
    private func runTakeover() async -> String? {
        guard !BundleFlavor.isStubActive else {
            TrayLog.info("takeover skipped (stub mode)")
            return nil
        }
        let myFlavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        let rt: RtClient
        if BundleFlavor.isDevBuild {
            let home = AppHome.current
            switch FlavorLaunch.devTakeoverRoute(rtOwner: FlavorLaunchState.rtOwner(home: home),
                                                 config: DevSourceConfigReader.read(home: home),
                                                 fileExists: { FileManager.default.fileExists(atPath: $0) }) {
            case .wrapper:
                guard let wrapper = RtClientFactory.make() else { return FlavorStandDownCopy.devTakeoverUnavailable }
                rt = wrapper
            case .source(let location):
                TrayLog.info("takeover runs the stored checkout", ["cli": location.argumentPrefix.last ?? ""])
                rt = RtClientFactory.make(location: location)
            case .unavailable:
                return FlavorStandDownCopy.devTakeoverUnavailable
            }
        } else {
            guard let bundled = RtClientFactory.make() else {
                return "\(Brand.displayName) could not find its rt command, so it can't switch this Mac to \(myFlavor)."
            }
            rt = bundled
        }
        let verb = "flavor takeover"
        do {
            let r = try await rt.run(FlavorLaunch.takeoverArguments(myFlavorIsDev: BundleFlavor.isDevBuild), stdin: nil)
            guard r.exitCode == 0 else { return r.userError?.message ?? r.failureCopy(verb: verb) }
            TrayLog.info("took this Mac over", ["flavor": myFlavor, "reply": String(decoding: r.stdout.prefix(2000), as: UTF8.self)])
            return nil
        } catch {
            return (error as? RtClientError)?.copy ?? "rt \(verb) failed to start."
        }
    }

    /// A login item that lost the Mac to the other app: it gives up its own
    /// login item and every agent it registers, then quits. Only this app can
    /// unregister them, and only opening it by hand brings it back.
    @MainActor
    private func retireSelf(body: String) {
        let myFlavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        Task { @MainActor in
            _ = await AppFlavorTeardown.run(lifecycle: daemonLifecycle)
            // The notification is the only trace this leaves, so the quit waits
            // for delivery, with a backstop for a callback that never comes.
            StandDownNotice.post(title: FlavorStandDownCopy.notificationTitle(myFlavor: myFlavor), body: body,
                                 identifier: "mattstack-flavor-stand-down") {
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { NSApp.terminate(nil) }
        }
    }

    /// Opens the launch's link(s), or just the app, in the owner and quits
    /// before anything registers. A link that arrives afterwards follows.
    @MainActor
    private func handOff(owner: String) {
        guard let mine = Bundle.main.bundleIdentifier,
              let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: FlavorIdentity.sibling(ofBundleID: mine))
        else {
            startNormalOperation()
            return
        }
        FlavorLaunchState.handOffApp = app
        let urls = FlavorLaunchState.launchURLs
        TrayLog.info("handing the launch to the app that owns this Mac", ["owner": owner, "app": app.path, "urls": urls.count])
        let finished: @Sendable (NSRunningApplication?, Error?) -> Void = { _, error in
            if let error { TrayLog.warn("hand-off open failed", ["err": String(describing: error)]) }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
        if urls.isEmpty {
            NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration(), completionHandler: finished)
        } else {
            NSWorkspace.shared.open(urls, withApplicationAt: app, configuration: NSWorkspace.OpenConfiguration(), completionHandler: finished)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { NSApp.terminate(nil) }
    }

    /// A launch this process could not identify while the other app runs:
    /// neither taking the Mac nor retiring this app happens on a guess.
    @MainActor
    private func askToTakeOver(other: String) {
        let myFlavor = FlavorIdentity.flavorName(isDevBuild: BundleFlavor.isDevBuild)
        let alert = NSAlert()
        alert.messageText = FlavorStandDownCopy.askTitle(other: other)
        alert.informativeText = FlavorStandDownCopy.askBody(myFlavor: myFlavor, other: other)
        alert.addButton(withTitle: FlavorStandDownCopy.switchButton(myFlavor: myFlavor))
        alert.addButton(withTitle: FlavorStandDownCopy.quitButton)
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else {
            TrayLog.info("takeover declined", ["other": other])
            NSApp.terminate(nil)
            return
        }
        takeOver()
    }

    /// `fatal` distinguishes a failure before this app serves (nothing is
    /// running, so quitting is the honest end) from one behind an app that is
    /// already serving, which keeps working.
    @MainActor
    private func reportTakeoverFailure(_ message: String, fatal: Bool) {
        TrayLog.error("flavor takeover failed", ["err": message, "fatal": fatal])
        let alert = NSAlert()
        alert.messageText = FlavorStandDownCopy.takeoverFailedTitle
        alert.informativeText = message
        alert.addButton(withTitle: fatal ? FlavorStandDownCopy.quitButton : "OK")
        alert.runModal()
        if fatal { NSApp.terminate(nil) }
    }

    /// Dock icon click with the last window closed: AppKit sends this instead
    /// of reopening anything on its own once the app has no windows. `flag`
    /// is true when a window is already visible, in which case the default
    /// system behavior (raise it) is left alone.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            // A notification click that routed to a pane activates this app
            // as a side effect; showing the shell window would upstage the
            // pane the user is being sent to.
            if Date() < suppressReopenShowUntil { return true }
            // `hasVisibleWindows` is false for a miniaturized window too, so
            // without this check a dock click would navigate to the oldest
            // badged decision on top of whatever Matt had open.
            let isMiniaturized = mattstackWindow?.window?.isMiniaturized ?? false
            Task { @MainActor in
                if !isMiniaturized, let model = self.windowModel, let request = model.firstBadgedRequest() {
                    self.mattstackWindow?.show()
                    if await model.open(request) { return }
                }
                if isMiniaturized { self.mattstackWindow?.window?.deminiaturize(nil) }
                // `windowModel.controller` is a weak back-reference; fall
                // back to the strongly-held `mattstackWindow` ivar if it's
                // ever nil so a Dock click can't silently no-op.
                if let controller = self.windowModel?.controller {
                    controller.show()
                } else {
                    self.mattstackWindow?.show()
                }
            }
        }
        return true
    }

    /// Dock-first quit interception (tray-and-quit spec, 2026-09-15): the
    /// tray menu's "Quit mattstack" is the only real quit (`quitConfirmed`).
    /// Every other path -- Cmd-Q with the window key, Dock right-click Quit
    /// -- closes the window instead (dropping the app back to `.accessory`
    /// via the existing `windowWillClose`) and cancels the termination, so
    /// daemon supervision never dies just because the window did. System
    /// shutdown/restart/logout are read from the quit AppleEvent's reason
    /// and always honored: this interception must never block the OS. Nor
    /// may it block Sparkle's installer, whose quit is what lets an update
    /// install and relaunch.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let quitEvent = NSAppleEventManager.shared().currentAppleEvent
        let reasonCode = quitEvent?.paramDescriptor(forKeyword: AEKeyword(kAEQuitReason))?.typeCodeValue
        let senderPID = quitEvent?.attributeDescriptor(forKeyword: AEKeyword(keySenderPIDAttr))?.int32Value ?? 0
        let senderBundleIdentifier = senderPID > 0
            ? NSRunningApplication(processIdentifier: senderPID)?.bundleIdentifier : nil
        let window = mattstackWindow?.window
        let windowOnScreen = (window?.isVisibleOrAppHidden ?? false) || (window?.isMiniaturized ?? false)
        let terminate = QuitReason.shouldTerminate(quitConfirmed: quitConfirmed, sessionEnding: systemSessionEnding,
                                                   updateInstalling: updateInstalling,
                                                   senderBundleIdentifier: senderBundleIdentifier,
                                                   reasonCode: reasonCode, windowOnScreen: windowOnScreen)
        if updateInstalling {
            TrayLog.info("quit during update install", ["sender": senderBundleIdentifier ?? "none",
                                                        "terminate": terminate])
        }
        if terminate {
            return .terminateNow
        }
        Task { @MainActor in
            if let controller = self.windowModel?.controller {
                controller.close()
            } else {
                self.mattstackWindow?.close()
            }
        }
        return .terminateCancel
    }

    @MainActor
    private func buildServices() {
        permissionsService = PermissionsService(bundleId: Bundle.main.bundleIdentifier ?? "com.mattstack.app",
                                                agentStatuses: { [weak self] in self?.servicesRegistrar.smStatuses() ?? [] },
                                                runner: SystemCommandRunner())
        servicesRegistrar = ServicesRegistrar(bundlePath: Bundle.main.bundlePath, runner: SystemCommandRunner())
        daemonLifecycle.services = servicesRegistrar
        servicesRegistrar.onHandDeckBlocked = { TrayState.shared.handDeckBlocked = $0 }
        if !BundleFlavor.isStubActive {
            deckLifecycle = DeckLifecycle(registrar: servicesRegistrar, daemon: daemonLifecycle)
        }
        let privileged = PrivilegedInstaller(bundlePath: Bundle.main.bundlePath, escalator: AuthorizationServicesEscalator())
        // Stub mode never lets a real provider reach a mutating/probing call.
        #if DEBUG
        let servicesForNeeds: ServicesProviding = BundleFlavor.isStubActive ? StubServicesProvider() : servicesRegistrar
        let privilegedForNeeds: PrivilegedInstalling = BundleFlavor.isStubActive ? StubPrivilegedInstaller() : privileged
        let permissionProbe: PermissionProbing? = BundleFlavor.isStubActive ? StubPermissionProbe() : nil
        #else
        let servicesForNeeds: ServicesProviding = servicesRegistrar
        let privilegedForNeeds: PrivilegedInstalling = privileged
        let permissionProbe: PermissionProbing? = nil
        #endif
        needBroker = NeedBroker(services: servicesForNeeds, privileged: privilegedForNeeds)
        let model = WindowModel()
        windowModel = model
        mattstackWindow = MattstackWindowController(model: model)
        // Warmed at launch, not at first show: a handoff POST that arrives
        // before the window has ever opened would otherwise wait out this
        // fetch and blow the caller's 300ms budget, which fails open and
        // serves the page in the browser instead.
        Task { await model.ensureCatalogLoaded() }
        let poller = BadgePoller(model: model)
        badgePoller = poller
        poller.start()
        let windowBridge = WindowOpenBridge()
        windowBridge.appDelegate = self
        notificationManager.appDelegate = self
        // Assigned here, in buildServices(), and not in setupTrayServer():
        // applicationDidFinishLaunching runs buildServices() before it starts
        // the listener, so no connection can arrive while `routes` is still
        // nil and fall through to the legacy 404 handler.
        TrayServer.shared.routes = TrayRoutes(permissions: permissionsService, services: servicesForNeeds,
                                              needs: needBroker, updater: updater, version: self, window: windowBridge)
        rtClient = RtClientFactory.make()
        notificationManager.rt = rtClient
        if let rt = rtClient {
            herdrRestart = HerdrRestartModel(rt: rt)
            Task { await NotificationManager.sounds.load(rt: rt) }
            let notifications = notificationManager
            coordinator = SetupCoordinator(rt: rt, permissions: permissionsService, permissionProbe: permissionProbe, needs: needBroker, updater: updater,
                                           notify: { notifications.fireSetupProgress(title: $0.title, body: $0.body) },
                                           registerLoginItem: { [weak self] in self?.autoRegisterLoginItem() })
            if let code = pendingJoinCode {
                pendingJoinCode = nil
                coordinator?.handleJoin(code: code)
            }
            if let origin = pendingDevLoginOrigin {
                pendingDevLoginOrigin = nil
                coordinator?.showDevLoginAdd(origin: origin)
            }
        } else {
            if pendingJoinCode != nil {
                pendingJoinCode = nil
                TrayLog.warn("join link received but rt could not be resolved; dropping")
            }
            if pendingDevLoginOrigin != nil {
                pendingDevLoginOrigin = nil
                TrayLog.warn("dev-logins link received but rt could not be resolved; dropping")
            }
        }
        if let request = pendingOpen {
            pendingOpen = nil
            Task { @MainActor in
                let opened = await model.open(request)
                if !opened {
                    model.controller?.show()
                    TrayLog.warn("unknown app", ["app": request.app])
                }
            }
        }
        updaterObservation = updater.observe(\.canCheckForUpdates, options: [.initial, .new]) { u, _ in
            DispatchQueue.main.async { TrayState.shared.canCheckForUpdates = u.canCheckForUpdates }
        }
    }

    /// The machine store learns where this bundle lives, every launch — rt
    /// owns the store, so the app only ever writes through `rt settings set`.
    private func recordAppPath() async {
        guard let rt = rtClient else { return }
        do {
            let r = try await rt.run(AppPathSetting.arguments(bundlePath: Bundle.main.bundlePath), stdin: nil)
            if r.exitCode != 0 {
                TrayLog.warn("mattstack.appPath write failed", ["exit": Int(r.exitCode), "err": r.userError?.message ?? r.failureCopy(verb: "settings set")])
            }
        } catch {
            TrayLog.warn("mattstack.appPath write failed to start", ["err": (error as? RtClientError)?.copy ?? "rt settings set failed to start."])
        }
    }

    /// rt decides whether anything happens (setup not finished, already
    /// applied for this version, or a run); the tray only spawns the verb once the
    /// agents have settled and logs the done line.
    @MainActor
    private func runSetupUpdateAfterLaunch() async {
        guard let rt = rtClient, let coordinator, coordinator.setupIsComplete else { return }
        do {
            let r = try await rt.run(["setup", "update", "--json"], stdin: nil)
            let outcome = SetupUpdateOutcome.parse(stdout: r.stdout)
            TrayLog.info("setup update after launch",
                         ["exit": Int(r.exitCode), "ok": outcome.ok, "skipped": outcome.skipped ?? "",
                          "failedSteps": outcome.failedSteps.joined(separator: ","), "needsYou": outcome.needsYou])
            if outcome.needsYou { coordinator.openSetupStatus() }
        } catch {
            TrayLog.warn("setup update failed to start", ["err": (error as? RtClientError)?.copy ?? "rt setup update failed to start."])
        }
    }

    /// herdr not installed is not shown here: setup's `tool.herdr` row already
    /// says so. The verb reports its state; the tray only logs it.
    @MainActor
    private func runHerdrStartAfterLaunch() async {
        guard let rt = rtClient, let coordinator, coordinator.setupIsComplete else { return }
        do {
            let r = try await rt.run(["herdr", "start", "--json"], stdin: nil)
            TrayLog.info("herdr start after launch",
                         ["exit": Int(r.exitCode), "result": String(decoding: r.stdout, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)])
        } catch {
            TrayLog.warn("herdr start failed to start", ["err": (error as? RtClientError)?.copy ?? "rt herdr start failed to start."])
        }
    }

    @MainActor
    private func checkHerdrServers(evenIfRecent: Bool = false) async {
        guard let model = herdrRestart, coordinator?.setupIsComplete == true else { return }
        if evenIfRecent { await model.refresh() } else { await model.refreshIfDue() }
    }

    /// Checked again before asking: the servers may have moved since the menu was drawn, and the names must be today's.
    @MainActor
    private func askToRestartHerdr() {
        guard let model = herdrRestart else { return }
        Task { @MainActor in
            switch await model.refresh() {
            case .current:
                HerdrRestartAlert.inform(HerdrRestartCopy.nothingTitle, HerdrRestartCopy.nothingBody)
            case .failed(let why):
                HerdrRestartAlert.inform(HerdrRestartCopy.checkFailedTitle, why)
            case .stale(let names):
                guard HerdrRestartAlert.confirm(names) else { return }
                let error = await model.restart(names)
                TrayLog.info("herdr restart", ["servers": names.joined(separator: ","), "err": error ?? ""])
                if let error { HerdrRestartAlert.inform(HerdrRestartCopy.failedTitle, error) }
            }
        }
    }

    /// AppKit routes a key equivalent only when a menu item claims it, so an
    /// LSUIElement app's menu has to carry them itself: ⌘, for Settings,
    /// ⌘H / ⌥⌘H to hide, ⌘W / ⌘M for the key window, which otherwise do
    /// nothing at all, and ⌘[ / ⌘] for the showing tab's back and forward.
    private func installMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About \(Brand.displayName)", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
                        keyEquivalent: "").setAccessibilityIdentifier(AXID.menuAppAbout)
        appMenu.addItem(withTitle: "Check for Updates…", action: #selector(checkForUpdates),
                        keyEquivalent: "").setAccessibilityIdentifier(AXID.menuAppCheckForUpdates)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Settings…", action: #selector(showSettings),
                        keyEquivalent: ",").setAccessibilityIdentifier(AXID.menuAppSettings)
        appMenu.addItem(withTitle: "Setup status…", action: #selector(showSetupStatus),
                        keyEquivalent: "").setAccessibilityIdentifier(AXID.menuAppSetupStatus)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide \(Brand.displayName)", action: #selector(NSApplication.hide(_:)),
                        keyEquivalent: "h").setAccessibilityIdentifier(AXID.menuAppHide)
        let hideOthers = appMenu.addItem(withTitle: "Hide Others",
                                         action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        hideOthers.setAccessibilityIdentifier(AXID.menuAppHideOthers)
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)),
                        keyEquivalent: "").setAccessibilityIdentifier(AXID.menuAppShowAll)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit \(Brand.displayName)", action: #selector(NSApplication.terminate(_:)),
                        keyEquivalent: "q").setAccessibilityIdentifier(AXID.menuAppQuit)
        appItem.submenu = appMenu
        let editItem = NSMenuItem(); main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.addItem(.separator())
        edit.addItem(FindMenu.submenuItem())
        editItem.submenu = edit
        main.addItem(HistoryMenu.menuItem())
        let windowItem = NSMenuItem(); main.addItem(windowItem)
        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowItem.submenu = windowMenu
        let helpItem = NSMenuItem(); main.addItem(helpItem)
        let help = NSMenu(title: "Help")
        help.autoenablesItems = false
        let ask = help.addItem(withTitle: "Ask Maude…", action: #selector(showHelpRequest), keyEquivalent: "")
        ask.setAccessibilityIdentifier(AXID.menuHelpAsk)
        let askLine = NSMenuItem.separator()
        help.addItem(askLine)
        askMenuItems = (ask, askLine)
        MainActor.assumeIsolated { applyHelpAvailability() }
        help.delegate = self
        help.addItem(withTitle: "\(Brand.displayName) Help", action: #selector(openDocsSite),
                     keyEquivalent: "?").setAccessibilityIdentifier(AXID.menuHelpDocs)
        help.addItem(withTitle: "View Logs…", action: #selector(viewDaemonLogs),
                     keyEquivalent: "").setAccessibilityIdentifier(AXID.menuHelpViewLogs)
        help.addItem(withTitle: "Open Crash Log", action: #selector(openCrashLog),
                     keyEquivalent: "").setAccessibilityIdentifier(AXID.menuHelpOpenCrashLog)
        helpItem.submenu = help
        NSApp.mainMenu = main
        NSApp.helpMenu = help
    }

    /// Hidden with no one to ask, greyed with the reason while something is missing.
    @MainActor
    private func applyHelpAvailability() {
        guard let (ask, line) = askMenuItems else { return }
        let a = helpModel.availability
        ask.title = "Ask \(a.bot)…"
        ask.isHidden = !a.isOffered
        line.isHidden = !a.isOffered
        ask.isEnabled = a.isReady
        ask.toolTip = a.reason
    }

    /// The menu that asked shows the last answer; this one is for the next time it opens.
    @MainActor
    private func refreshHelpAvailability() {
        Task { @MainActor in
            await helpModel.refreshAvailability()
            applyHelpAvailability()
        }
    }

    @objc private func showHelpRequest() { MainActor.assumeIsolated { helpWindow.show() } }

    @objc private func openDocsSite() {
        NSWorkspace.shared.open(DocsSite.home)
    }

    /// Gatekeeper's translocation and a DMG mount both make SMAppService and
    /// Sparkle unusable — the only recovery is a real, on-disk copy.
    private func showMoveToApplicationsAlert() {
        let alert = NSAlert()
        alert.messageText = "Move \(Brand.displayName) to Applications"
        alert.informativeText = "\(Brand.displayName) is running from a disk image or a temporary location, so it can't register its background services. Drag \(FlavorIdentity.bundleName(ofFlavor: "prod")) to /Applications (or ~/Applications) and open it from there."
        alert.addButton(withTitle: "Quit")
        alert.runModal()
        NSApp.terminate(nil)
    }

    @objc private func handleGetURL(_ event: NSAppleEventDescriptor, with reply: NSAppleEventDescriptor) {
        guard let s = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
              let url = URL(string: s) else { return }
        let seen = FlavorLaunchState.launchURLs.contains(url)
        if !seen { FlavorLaunchState.launchURLs.append(url) }
        if let owner = FlavorLaunchState.handOffApp {
            if !seen { NSWorkspace.shared.open([url], withApplicationAt: owner, configuration: NSWorkspace.OpenConfiguration()) }
            return
        }
        if let code = JoinLink.code(from: url) {
            Task { @MainActor in
                guard let coordinator else {
                    // Launch-by-link: the kAEGetURL event can arrive before
                    // buildServices() constructs the coordinator. buildServices()
                    // drains this once it exists.
                    pendingJoinCode = code
                    return
                }
                coordinator.handleJoin(code: code)
            }
            return
        }
        if let origin = DevLoginLink.origin(from: url) {
            Task { @MainActor in
                guard let coordinator else { pendingDevLoginOrigin = origin; return }
                coordinator.showDevLoginAdd(origin: origin)
            }
            return
        }
        if let request = OpenLink.request(from: url) ?? OpenLink.request(fromHTTPS: url) {
            Task { @MainActor in
                guard let windowModel else { pendingOpen = request; return }
                let opened = await windowModel.open(request)
                if !opened {
                    windowModel.controller?.show()
                    TrayLog.warn("unknown app", ["app": request.app])
                }
            }
            return
        }
        if url.scheme == "https" || url.scheme == "http" {
            // Delivered an https URL we don't own (a router misfire): punt to
            // the default browser rather than swallowing it. Loop invariant:
            // never forward to whichever app macOS would hand this URL back
            // to -- registering as an https/http handler means that app can
            // be us (set as default browser, or an over-broad router rule),
            // and forwarding to ourselves would re-enter this same handler.
            if NSWorkspace.shared.urlForApplication(toOpen: url) == Bundle.main.bundleURL {
                TrayLog.warn("dropped https URL that would route back to mattstack", ["scheme": url.scheme ?? "", "host": url.host ?? ""])
                return
            }
            NSWorkspace.shared.open(url)
            return
        }
        // Never the raw string: an unrecognized URL can carry a malformed invite code in its path.
        TrayLog.warn("ignored URL", ["scheme": url.scheme ?? "", "host": url.host ?? ""])
    }

    /// NotificationManager's click handler calls this for a URL that parsed
    /// as a mattstack app link -- same routing as handleGetURL's open branch
    /// above (the pendingOpen queue included, for the same launch-by-link
    /// race, even though a notification click realistically can't arrive
    /// before buildServices() since nothing can fire a notification before
    /// setupNotifications() runs there too).
    func routeNotificationOpen(_ request: OpenRequest) {
        Task { @MainActor in
            guard let windowModel else { pendingOpen = request; return }
            let opened = await windowModel.open(request)
            if !opened {
                windowModel.controller?.show()
                TrayLog.warn("unknown app", ["app": request.app])
            }
        }
    }

    /// The tray menu's "Open mattstack" posts `.showMattstackWindow` and
    /// lands here: always show(), never toggle --
    /// toggling is reserved for the global hotkey alone, or "Open mattstack"
    /// would sometimes close the window instead of raising it. Mirrors
    /// applicationShouldHandleReopen's same weak-controller fallback.
    @objc private func showMattstackWindow() {
        Task { @MainActor in
            if let controller = self.windowModel?.controller {
                controller.show()
            } else {
                self.mattstackWindow?.show()
            }
            await self.checkHerdrServers()
        }
    }
    private var suppressReopenShowUntil: Date = .distantPast

    /// NotificationManager calls this just before following a pane-bound
    /// click route, so the activation that click causes does not also
    /// raise the shell window.
    func suppressReopenShow(for seconds: TimeInterval) {
        suppressReopenShowUntil = Date().addingTimeInterval(seconds)
    }

    @objc private func handleSystemSessionEnding() { systemSessionEnding = true }
    @objc private func showSetupStatus() { Task { @MainActor in coordinator?.openSetupStatus() } }
    @objc private func resumeSetup() { Task { @MainActor in coordinator?.resumeSetup() } }
    @objc private func showSettings() { Task { @MainActor in coordinator?.showSettings() } }
    @objc private func showTeamSettings() { Task { @MainActor in coordinator?.showSettings(pane: .team) } }
    @objc private func showUninstall() { Task { @MainActor in coordinator?.showSettings(pane: .uninstall) } }
    @objc private func showSettingsAccounts() { Task { @MainActor in coordinator?.showSettings(pane: .accounts) } }
    @objc private func appsChanged() { Task { @MainActor in await windowModel?.invalidateCatalog() } }

    private static var isDebugBuild: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    @MainActor
    private func showTestDrive() {
        let controller = testDrive ?? TestDriveController(permissions: permissionsService, updater: updater)
        testDrive = controller
        controller.showPicker()
    }

    func applicationWillTerminate(_ notification: Notification) {
        statusTimer?.invalidate()
        notificationTimer?.invalidate()
        TrayServer.shared.stop()
        MainActor.assumeIsolated { testDrive?.shutDown() }
    }

    // MARK: - Login Item

    /// Idempotent start-at-login registration (spec MAT-383 §3).
    ///
    /// A flavor switch installs a DIFFERENT bundle id, so the outgoing
    /// flavor's login item does nothing for the incoming one — without this
    /// the user has to re-toggle "Start at Login" by hand after every switch.
    ///
    /// The user's own choice still wins: the panel toggle records an opt-out
    /// when they switch it OFF, and an explicitly disabled login item is
    /// never re-enabled here. Only `.notRegistered` is acted on —
    /// `.requiresApproval` is the user's pending decision in System Settings
    /// and re-registering would not change it.
    private func autoRegisterLoginItem() {
        guard !BundleFlavor.isStubActive else {
            TrayLog.info("login item auto-register skipped (stub mode)")
            return
        }
        guard !LoginItemPreference.isOptedOut else {
            TrayLog.info("login item auto-register skipped (user opted out)")
            Task { @MainActor in self.startLoginItemRead() }
            return
        }
        // Off the main thread: every SMAppService call waits on smd, and a
        // wedged smd held the main thread here and froze launch.
        Task.detached(priority: .utility) { [weak self] in
            if SMAppService.mainApp.status == .notRegistered {
                do {
                    try SMAppService.mainApp.register()
                    TrayLog.info("login item auto-registered",
                                 ["status": TrayServer.statusName(SMAppService.mainApp.status)])
                } catch {
                    TrayLog.error("login item auto-register failed", ["err": String(describing: error)])
                }
            }
            await MainActor.run { self?.startLoginItemRead() }
        }
    }

    // MARK: - Menu Bar Setup

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateMenuBarTitle(status: .unknown)

        // Dock-first tray (spec 2026-09-15): assigning `.menu` makes AppKit
        // show it on any click, left or right, on its own -- no button
        // action/target of our own needed, unlike the old popover-toggle.
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        statusItem.menu = menu
    }

    /// Rebuilt from scratch on every `menuNeedsUpdate` (right before the
    /// tray menu is shown) so the daemon-status line, the Start at Login
    /// checkmark, the setup items, and the Check for Updates title are
    /// never stale.
    @MainActor
    private func rebuildTrayMenu(_ menu: NSMenu) {
        menu.removeAllItems()
        // Key equivalent is display-only here (a status-item menu's items
        // aren't live key equivalents unless the menu is open) -- it mirrors
        // HotkeyManager's actual ctrl-opt-cmd-M registration so the label
        // never drifts from the real hotkey.
        menu.addItem(ActionMenuItem("Open \(Brand.displayName)", axid: AXID.trayOpen,
                                    keyEquivalent: "m", keyEquivalentModifierMask: [.control, .option, .command]) {
            NotificationCenter.default.post(name: .showMattstackWindow, object: nil)
        })
        if BundleFlavor.isDevBuild { addDevBuildItems(to: menu) }
        menu.addItem(.separator())
        let statusText = TrayState.shared.statusText
        let status = Self.infoMenuItem(statusText, quiet: DaemonStatusLines.isQuiet(statusText))
        status.setAccessibilityIdentifier(AXID.trayStatus)
        menu.addItem(status)
        let diagnostics = DaemonStatusLines.diagnostics(status: statusText,
                                                        bootVerdict: TrayState.shared.bootVerdict,
                                                        lastCrashReason: TrayState.shared.lastCrashReason)
        for line in diagnostics {
            menu.addItem(Self.infoMenuItem(line, quiet: false))
        }
        if deckLifecycle != nil {
            let deckText = TrayState.shared.deckStatusText
            let deckStatus = Self.infoMenuItem(deckText, quiet: DeckStatusLines.isQuiet(deckText))
            deckStatus.setAccessibilityIdentifier(AXID.trayDeckStatus)
            menu.addItem(deckStatus)
            if let diagnostic = TrayState.shared.deckDiagnostic {
                menu.addItem(Self.infoMenuItem(diagnostic, quiet: false))
            }
        }
        addHerdrRestartItems(to: menu)
        menu.addItem(.separator())
        menu.addItem(ActionMenuItem("Processes…", axid: AXID.trayProcesses) { [weak self] in
            MainActor.assumeIsolated { self?.detachProcessPanel() }
        })
        let worktrees = ActionMenuItem("Worktrees…", axid: AXID.trayWorktrees) { [weak self] in
            MainActor.assumeIsolated { self?.showWorktreePanel() }
        }
        Self.applyWorktreesBadge(worktrees, triageCounts)
        menu.addItem(worktrees)
        worktreesMenuItem = worktrees
        refreshTriageCount()
        menu.addItem(.separator())
        if helpModel.availability.isOffered {
            let ask = ActionMenuItem("Ask \(helpModel.availability.bot)…", axid: AXID.trayAsk) { [weak self] in
                MainActor.assumeIsolated { self?.showHelpRequest() }
            }
            ask.isEnabled = helpModel.availability.isReady
            ask.toolTip = helpModel.availability.reason
            menu.addItem(ask)
        }
        refreshHelpAvailability()
        menu.addItem(ActionMenuItem("Settings…", axid: AXID.traySettings) {
            NotificationCenter.default.post(name: .rtShowSettings, object: nil)
        })
        for entry in SetupCompletion.menuEntries(finished: SetupSession.isFinished) {
            switch entry {
            case .resume:
                menu.addItem(ActionMenuItem("Resume setup…", axid: AXID.trayResumeSetup) {
                    NotificationCenter.default.post(name: .rtResumeSetup, object: nil)
                })
            case .status:
                menu.addItem(ActionMenuItem("Setup status…", axid: AXID.traySetupStatus) {
                    NotificationCenter.default.post(name: .rtShowSetupStatus, object: nil)
                })
            }
        }
        if TestDrive.isAvailable(isDevBuild: BundleFlavor.isDevBuild, isDebugBuild: Self.isDebugBuild) {
            menu.addItem(ActionMenuItem("Test drive setup…", axid: AXID.trayTestDrive) { [weak self] in
                MainActor.assumeIsolated { self?.showTestDrive() }
            })
        }
        menu.addItem(troubleshootMenuItem())
        menu.addItem(.separator())
        menu.addItem(ActionMenuItem("Start at Login", state: loginItemEnabled ? .on : .off, axid: AXID.trayStartAtLogin) { [weak self] in
            self?.toggleTrayStartAtLogin()
        })
        let updateItem = ActionMenuItem(trayUpdateMenuTitle, axid: AXID.trayCheckForUpdates) {
            NotificationCenter.default.post(name: .rtCheckUpdates, object: nil)
        }
        updateItem.isEnabled = canCheckForUpdates
        menu.addItem(updateItem)
        menu.addItem(.separator())
        menu.addItem(ActionMenuItem("Uninstall \(Brand.displayName)…", axid: AXID.trayUninstall) {
            NotificationCenter.default.post(name: .rtShowUninstall, object: nil)
        })
        menu.addItem(.separator())
        menu.addItem(ActionMenuItem("Quit \(Brand.displayName)", axid: AXID.trayQuit) { [weak self] in
            self?.quitFromTray()
        })
    }

    @MainActor
    private func addHerdrRestartItems(to menu: NSMenu) {
        guard let model = herdrRestart else { return }
        let items = HerdrRestartMenu.items(model) { [weak self] in
            MainActor.assumeIsolated { self?.askToRestartHerdr() }
        }
        items.forEach(menu.addItem)
        Task { @MainActor [weak self] in
            await self?.checkHerdrServers()
            HerdrRestartMenu.apply(model, to: items)
        }
    }

    @MainActor
    private func troubleshootMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Troubleshoot", action: nil, keyEquivalent: "")
        item.setAccessibilityIdentifier(AXID.trayTroubleshoot)
        let sub = NSMenu()
        sub.autoenablesItems = false
        sub.addItem(ActionMenuItem("Restart Daemon", axid: AXID.trayRestartDaemon) {
            NotificationCenter.default.post(name: .rtRestartDaemon, object: nil)
        })
        if deckLifecycle != nil {
            sub.addItem(ActionMenuItem("Restart Deck", axid: AXID.trayRestartDeck) {
                NotificationCenter.default.post(name: .rtRestartDeck, object: DeckLifecycle.menuOrigin)
            })
        }
        sub.addItem(ActionMenuItem("View Logs…", axid: AXID.trayViewLogs) {
            NotificationCenter.default.post(name: .rtViewDaemonLogs, object: nil)
        })
        sub.addItem(ActionMenuItem("Open Crash Log", axid: AXID.trayOpenCrashLog) {
            NotificationCenter.default.post(name: .rtOpenCrashLog, object: nil)
        })
        item.submenu = sub
        return item
    }

    /// Disabled so it never highlights or fires; AppKit draws an attributed
    /// title's explicit color as given, so the line is not dimmed.
    @MainActor
    static func infoMenuItem(_ title: String, quiet: Bool) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.attributedTitle = NSAttributedString(string: title, attributes: [
            .font: NSFont.menuFont(ofSize: 0),
            .foregroundColor: quiet ? NSColor.secondaryLabelColor : NSColor.labelColor,
        ])
        item.isEnabled = false
        return item
    }

    @MainActor
    private func addDevBuildItems(to menu: NSMenu) {
        let state = TrayState.shared
        let watcher = DevBuildWatcher.shared
        watcher.check()
        // A ready build replaces the rebuild items: restarting into it is the
        // one next step. (A build mid-stage is about to replace it, so it
        // only counts once the rebuild has finished.)
        if let stamp = state.stagedBuildStamp, state.devRebuild != .building {
            menu.addItem(ActionMenuItem("New build · Restart (\(stamp))", axid: AXID.trayDevRestart) { [weak self] in
                self?.restartIntoStagedBuild()
            })
            menu.addItem(ActionMenuItem("Discard New Build", axid: AXID.trayDevDiscard) { watcher.discardStaged() })
            return
        }
        let last = watcher.lastSource
        if let tree = last {
            let name = (tree as NSString).lastPathComponent
            let title: String
            switch state.devRebuild {
            case .idle: title = "Rebuild (\(name))"
            case .building: title = "Building \(name)…"
            case .failed: title = "Rebuild (\(name)), last try failed"
            }
            let item = ActionMenuItem(title, axid: AXID.trayDevRebuild) { watcher.rebuild() }
            item.isEnabled = state.devRebuild != .building
            menu.addItem(item)
        }
        guard state.devRebuild != .building else { return }
        let from = NSMenuItem(title: "Rebuild from", action: nil, keyEquivalent: "")
        from.setAccessibilityIdentifier(AXID.trayDevRebuildFrom)
        let sub = NSMenu()
        populateRebuildFrom(sub, last: last)
        // Menus can be edited while open, so a list that arrives late fills
        // the submenu in place.
        watcher.onSourcesChanged = { [weak self, weak sub] in
            guard let self, let sub else { return }
            self.populateRebuildFrom(sub, last: DevBuildWatcher.shared.lastSource)
        }
        from.submenu = sub
        menu.addItem(from)
        watcher.refreshSources()
    }

    /// Grouped so a pile of worktrees stays out of the way: the main
    /// checkout, the few most recently active trees, and the rest one level
    /// down.
    @MainActor
    private func populateRebuildFrom(_ menu: NSMenu, last: String?) {
        menu.removeAllItems()
        let watcher = DevBuildWatcher.shared
        let groups = RebuildSources.group(watcher.sources, recentLimit: 5)
        let cached = watcher.cachedBuilds()
        func item(_ source: RebuildSource) -> NSMenuItem {
            let named = source.branch.map { $0 == source.name ? source.name : "\(source.name) · \($0)" } ?? source.name
            let label = RebuildSources.isCached(source, in: cached) ? "\(named) · cached" : named
            let it = ActionMenuItem(label, state: source.path == last ? .on : .off, axid: AXID.trayDevRebuildSource) {
                watcher.rebuild(from: source.path)
            }
            return it
        }
        if watcher.sources.isEmpty {
            let title = switch watcher.sourcesState {
            case .loading: "Loading worktrees…"
            case .unreachable: "rt daemon not answering"
            case .loaded: "No \(Brand.displayName) worktrees"
            }
            let loading = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            loading.isEnabled = false
            menu.addItem(loading)
            return
        }
        if !groups.main.isEmpty {
            menu.addItem(.sectionHeader(title: "Main checkout"))
            groups.main.forEach { menu.addItem(item($0)) }
        }
        if !groups.recent.isEmpty {
            menu.addItem(.sectionHeader(title: "Recent worktrees"))
            groups.recent.forEach { menu.addItem(item($0)) }
        }
        let older = groups.moreRt + groups.moreOther
        if !older.isEmpty {
            menu.addItem(.separator())
            let more = NSMenuItem(title: "More worktrees (\(older.count))", action: nil, keyEquivalent: "")
            let sub = NSMenu()
            if !groups.moreRt.isEmpty {
                sub.addItem(.sectionHeader(title: "rt worktrees"))
                groups.moreRt.forEach { sub.addItem(item($0)) }
            }
            if !groups.moreOther.isEmpty {
                sub.addItem(.sectionHeader(title: "Other"))
                groups.moreOther.forEach { sub.addItem(item($0)) }
            }
            more.submenu = sub
            menu.addItem(more)
        }
    }

    @MainActor @objc private func devRebuildChanged() {
        updateMenuBarTitle(status: TrayState.shared.health)
    }

    @MainActor @objc private func restartIntoStagedBuild() {
        DevBuildWatcher.shared.restartIntoStaged { [weak self] in self?.quitFromTray() }
    }

    @MainActor
    private var trayUpdateMenuTitle: String {
        if let tag = TrayState.shared.updateAvailable {
            return "Update Available: \(tag)"
        }
        return "Check for Updates…"
    }

    @MainActor
    private var canCheckForUpdates: Bool {
        TrayState.shared.canCheckForUpdates || TrayState.shared.updateAvailable != nil
    }

    /// The user's start-at-login switch, and the authority on it. Launch
    /// auto-registers the login item so a flavor switch does not lose it,
    /// which must never undo a deliberate OFF: turning it off records an
    /// opt-out and turning it on clears it, each only after the
    /// SMAppService call succeeds.
    private func toggleTrayStartAtLogin() {
        let turnOff = loginItemEnabled
        Task.detached(priority: .utility) { [weak self] in
            do {
                if turnOff {
                    try await SMAppService.mainApp.unregister()
                    LoginItemPreference.isOptedOut = true
                } else {
                    try SMAppService.mainApp.register()
                    LoginItemPreference.isOptedOut = false
                }
            } catch {
                TrayLog.error("login item toggle failed", ["err": String(describing: error)])
            }
            await MainActor.run { self?.startLoginItemRead() }
        }
    }

    @objc private func loginItemChanged() {
        MainActor.assumeIsolated { startLoginItemRead() }
    }

    /// The menu draws `loginItemEnabled`, never a live status read: every
    /// SMAppService call waits on smd, and a wedged smd froze the app when
    /// the menu read it on the main thread.
    @MainActor
    private func startLoginItemRead() {
        guard !loginReadPending else {
            loginReadAgain = true
            return
        }
        loginReadPending = true
        Task { @MainActor in
            defer {
                loginReadPending = false
                if loginReadAgain {
                    loginReadAgain = false
                    startLoginItemRead()
                }
            }
            loginItemEnabled = await Task.detached(priority: .utility) {
                SMAppService.mainApp.status == .enabled
            }.value
            let approval = await needsLoginItemApproval()
            if currentHealth != .down, currentHealth != .starting {
                TrayState.shared.needsApproval = approval
            }
        }
    }

    /// The only real quit (dock-first spec 2026-09-15): every other path to
    /// termination is intercepted by `applicationShouldTerminate`.
    @objc private func quitFromTray() {
        quitConfirmed = true
        NSApp.terminate(nil)
    }

    /// Dark text on the dev orange (the splash's dev mark color): the pair
    /// holds its contrast whatever the menu bar shows through.
    private static let devMarkImage: NSImage = {
        let text = NSAttributedString(string: "dev", attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 9, weight: .bold),
            .foregroundColor: NSColor(calibratedRed: 0.10, green: 0.07, blue: 0.02, alpha: 1),
        ])
        let textSize = text.size()
        let size = NSSize(width: ceil(textSize.width) + 8, height: 13)
        return NSImage(size: size, flipped: false) { rect in
            NSColor(calibratedRed: 1.0, green: 0.70, blue: 0.28, alpha: 1).setFill()
            NSBezierPath(roundedRect: rect, xRadius: 3.5, yRadius: 3.5).fill()
            text.draw(at: NSPoint(x: (rect.width - textSize.width) / 2, y: (rect.height - textSize.height) / 2))
            return true
        }
    }()

    /// Update the menu bar button with "m" text + colored status dot.
    private func updateMenuBarTitle(status: DaemonHealth) {
        guard let button = statusItem.button else { return }

        let dotColor: NSColor
        switch status {
        case .healthy:
            dotColor = .systemGreen
        case .starting:
            dotColor = .systemYellow
        case .warning:
            dotColor = .systemOrange
        case .degraded:
            dotColor = .systemPink
        case .down:
            dotColor = .systemRed
        case .unknown:
            dotColor = .tertiaryLabelColor
        }

        button.setAccessibilityLabel(Brand.displayName)

        let attributed = NSMutableAttributedString()
        switch Brand.menuBar {
        case .wordmark: Self.appendWordmark(to: attributed)
        }

        // Dev flavor wears a visible mark (spec MAT-383 §3) — the dev and
        // prod trays are otherwise identical in the menu bar, and mistaking
        // one for the other is how you debug the wrong daemon.
        if BundleFlavor.isDevBuild {
            // A filled pill, not colored text: the menu bar is translucent,
            // so orange text washed out on light wallpapers.
            let pill = NSTextAttachment()
            pill.image = Self.devMarkImage
            let mark = NSMutableAttributedString(attributedString: NSAttributedString(attachment: pill))
            mark.addAttribute(.baselineOffset, value: -2.5, range: NSRange(location: 0, length: mark.length))
            attributed.append(NSAttributedString(string: " "))
            attributed.append(mark)
            // The status button is only ever touched on main.
            let (rebuild, staged) = MainActor.assumeIsolated {
                (TrayState.shared.devRebuild, TrayState.shared.stagedBuildStamp)
            }
            let status: (String, NSColor)? = switch (rebuild, staged) {
            case (.building, _): (" building…", .secondaryLabelColor)
            case (.failed, _): (" build failed", .systemRed)
            case (.idle, .some): (" new build ready", .systemBlue)
            case (.idle, .none): nil
            }
            if let (text, color) = status {
                attributed.append(NSAttributedString(string: text, attributes: [
                    .font: NSFont.systemFont(ofSize: 10, weight: .medium),
                    .foregroundColor: color,
                ]))
            }
        }

        // Space
        attributed.append(NSAttributedString(string: " "))

        // Colored dot
        let dotAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 8),
            .foregroundColor: dotColor,
        ]
        attributed.append(NSAttributedString(string: "●", attributes: dotAttrs))

        button.attributedTitle = attributed
    }

    /// The "m" in monospace, matching the app icon's wordmark, then the
    /// SF Symbol closest to the icon's lucide "layers" glyph. Palette
    /// labelColor keeps both tracking the menu bar's light or dark look; the
    /// flavor colors belong to the app icon only.
    private static func appendWordmark(to attributed: NSMutableAttributedString) {
        let mAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .medium),
            .foregroundColor: NSColor.labelColor,
        ]
        attributed.append(NSAttributedString(string: "m", attributes: mAttrs))

        if let symbol = NSImage(systemSymbolName: "square.3.layers.3d", accessibilityDescription: "stack")
            ?? NSImage(systemSymbolName: "square.stack.3d.up", accessibilityDescription: "stack") {
            let config = NSImage.SymbolConfiguration(pointSize: 10, weight: .medium)
                .applying(NSImage.SymbolConfiguration(paletteColors: [.labelColor]))
            let attachment = NSTextAttachment()
            attachment.image = symbol.withSymbolConfiguration(config) ?? symbol
            let mark = NSMutableAttributedString(attributedString: NSAttributedString(attachment: attachment))
            mark.addAttribute(.baselineOffset, value: -0.5, range: NSRange(location: 0, length: mark.length))
            attributed.append(NSAttributedString(string: " "))
            attributed.append(mark)
        }
    }

    // MARK: - Health Management

    @MainActor
    private func setHealth(_ health: DaemonHealth) {
        currentHealth = health
        updateMenuBarTitle(status: health)
        TrayState.shared.health = health
        switch health {
        case .starting:
            startingSince = Date()
            TrayState.shared.statusText = "Daemon: starting…"
            TrayState.shared.needsApproval = false
        case .down:
            TrayState.shared.statusText = "Daemon: not running"
            TrayState.shared.bootVerdict = nil
            guard !downReadPending else { return }
            downReadPending = true
            Task { @MainActor in
                defer { downReadPending = false }
                let daemonStatus = await daemonLifecycle.statusOffMain()
                let approval = await needsLoginItemApproval()
                guard case .down = currentHealth else { return }
                switch daemonStatus {
                case .requiresApproval:
                    TrayState.shared.statusText = "Daemon: needs approval in Login Items"
                    TrayState.shared.bootVerdict = nil
                case .notRegistered, .notFound:
                    TrayState.shared.statusText = "Daemon: not registered"
                    TrayState.shared.bootVerdict = nil
                case .enabled:
                    // launchd considers the job registered and enabled, yet
                    // `ping` isn't answering — alive but not serving, the third
                    // named verdict (S026), distinct from "not registered".
                    TrayState.shared.statusText = "Daemon: alive but not serving"
                    TrayState.shared.bootVerdict = "alive but not serving"
                default:
                    TrayState.shared.statusText = "Daemon: not running"
                    TrayState.shared.bootVerdict = nil
                }
                TrayState.shared.needsApproval = approval
            }
        default:
            break
        }
    }

    /// The worst status across every agent this bundle registers (daemon,
    /// deck, …), not just the daemon — a single-agent check would miss a
    /// second agent stuck in Login Items while the daemon itself is fine.
    private func needsLoginItemApproval() async -> Bool {
        let statuses = await servicesRegistrar?.smStatusesOffMain() ?? []
        return PermissionsService.combinedLoginItems(statuses) == "requiresApproval"
    }

    // MARK: - Actions

    @objc private func restartDeck(_ note: Notification) {
        guard let deckLifecycle else { return }
        let origin = note.object as? String ?? DeckLifecycle.menuOrigin
        Task { @MainActor in
            TrayState.shared.deckStatusText = DeckStatusLines.status(for: .held(.restartInFlight), pid: nil, runMode: nil)
            TrayState.shared.deckDiagnostic = nil
            _ = await deckLifecycle.restart(origin: origin)
            await refreshDeck()
        }
    }

    /// Runs beside `refreshStatus`, never behind it: deck can be down while
    /// the daemon answers, and the reverse.
    @MainActor
    private func refreshDeck() async {
        guard let deckLifecycle else { return }
        guard !isRefreshingDeck else {
            deckRefreshQueued = true
            return
        }
        isRefreshingDeck = true
        defer { isRefreshingDeck = false }
        var status: String
        var diagnostic: String?
        repeat {
            deckRefreshQueued = false
            (status, diagnostic) = await deckLifecycle.poll()
            TrayState.shared.deckStatusText = status
            TrayState.shared.deckDiagnostic = diagnostic
        } while deckRefreshQueued
        if DeckStatusLines.isQuiet(status), case .unreachable = windowModel?.deckWait {
            windowModel?.retryDeckWait()
        }
    }

    @objc private func restartDaemon() {
        Task { @MainActor in
            setHealth(.starting)

            // The op's own result is what makes the poll below meaningful: the
            // still-running OLD daemon answers isReachable too, so polling
            // after a failed or swallowed kickstart used to read as success.
            let ok = await daemonLifecycle.restartDaemon(origin: DaemonOrigin.menu)
            guard ok else {
                TrayLog.warn("menu restart failed; daemon not restarted")
                await refreshStatus()
                return
            }

            // Poll until it comes back (up to 8s)
            for _ in 0..<16 {
                try? await Task.sleep(nanoseconds: 500_000_000)
                if await daemonClient.isReachable() {
                    await refreshStatus()
                    return
                }
            }
            setHealth(.down)
        }
    }

    /// Open the logdy-based daemon log viewer in the user's default browser.
    /// If logdy is already serving on :5544 AND we know it's still current
    /// (see `isLogdyStale`), just opens the URL. Otherwise kills whatever
    /// holds :5544 (a foreign or stale instance), spawns `rt daemon logs
    /// --no-open`, and opens the URL only once logdy answers; when it never
    /// does, the user gets rt's own reason instead of a dead page.
    @objc private func viewDaemonLogs() {
        let url = LogViewerLaunch.url
        Task { @MainActor in
            // A second click mid-poll would spawn a rival rt, and its failure
            // would forget the first launch's spawn record.
            guard !self.logViewerLaunching else { return }
            self.logViewerLaunching = true
            defer { self.logViewerLaunching = false }
            let up = await self.isLogdyUp()
            if up && !self.isLogdyStale() {
                NSWorkspace.shared.open(url)
                return
            }
            if up {
                TrayLog.info("logdy on :5544 is stale or foreign; killing and respawning")
                self.killLogdy()
                // Give the port a moment to free before respawning.
                try? await Task.sleep(nanoseconds: 300_000_000)
            }
            guard let (task, captured) = self.spawnRtDaemonLogs() else {
                self.reportLogViewerFailure("rt daemon logs could not be started.")
                return
            }
            let deps = LogViewerWaitDeps(
                isUp: { await self.isLogdyUp() },
                exitStatus: { captured.exitStatus },
                output: { captured.text },
                sleep: { try? await Task.sleep(nanoseconds: 200_000_000) }
            )
            // rt gives logdy 5s before exiting with its own reason; 11s of
            // polling covers a cold dev-wrapper rt so that reason arrives
            // rather than a bare timeout.
            switch await LogViewerLaunch.awaitViewer(deps, attempts: 55) {
            case .open:
                NSWorkspace.shared.open(url)
            case .failed(let reason):
                self.forgetLogdySpawn()
                self.reportLogViewerFailure(reason)
            case .timedOut:
                if task.isRunning { task.terminate() }
                self.forgetLogdySpawn()
                self.reportLogViewerFailure(LogViewerLaunch.timedOutReason)
            }
        }
    }

    @MainActor
    private func reportLogViewerFailure(_ reason: String) {
        TrayLog.warn("log viewer did not start", ["reason": reason])
        let alert = NSAlert()
        alert.messageText = "Couldn't open the log viewer"
        alert.informativeText = reason
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    /// True when the logdy this tray believes is running on :5544 can no
    /// longer be trusted to be tailing current files (S080): we never
    /// spawned it (a leftover from a previous tray process, or logdy started
    /// by hand), the daemon has restarted since we spawned it (its old log
    /// file set may be gone), or a day boundary has passed since we spawned
    /// it (logdy was launched against yesterday's dated log files and never
    /// picks up today's -- the exact "week-old logs" footgun on record).
    private func isLogdyStale() -> Bool {
        guard let spawnedAt = logdySpawnedAt, let spawnedDay = logdySpawnedDay else { return true }
        if let daemonStartedAt = lastKnownDaemonStartedAt, daemonStartedAt > spawnedAt { return true }
        if spawnedDay != Self.dayString(for: Date()) { return true }
        return false
    }

    /// Kill whatever holds :5544 -- port 5544 exists only for this logdy
    /// viewer, so anything bound there is fair game to replace. Scoped to
    /// the TCP listener only (`-sTCP:LISTEN`): a bare `-ti:5544` also
    /// matches any client with an open connection TO that listener (e.g. a
    /// browser tab left on the logdy page), and `kill` on that PID would
    /// take out an unrelated process.
    private func killLogdy() {
        let script = "pids=$(/usr/sbin/lsof -nP -tiTCP:5544 -sTCP:LISTEN 2>/dev/null); if [ -n \"$pids\" ]; then kill $pids; fi"
        _ = TrayLog.runLogged("/bin/sh", ["-c", script], label: "kill stale logdy on :5544")
        logdySpawnedAt = nil
        logdySpawnedDay = nil
    }

    private static func dayString(for date: Date) -> String {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.timeZone = TimeZone.current
        return df.string(from: date)
    }

    /// Probe localhost:5544 with a short TCP connect.
    private func isLogdyUp() async -> Bool {
        return await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
            let conn = NWConnection(host: "127.0.0.1", port: 5544, using: .tcp)
            // Serialize resume checks — the state handler and the timeout run on
            // independent queues, and racing them can double-resume (a crash).
            let guardQueue = DispatchQueue(label: "rt.logdy-probe")
            var resumed = false
            let finish: (Bool) -> Void = { result in
                guardQueue.sync {
                    guard !resumed else { return }
                    resumed = true
                    conn.cancel()
                    cont.resume(returning: result)
                }
            }
            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    finish(true)
                case .failed:
                    finish(false)
                default: break
                }
            }
            conn.start(queue: .global())
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.3) {
                finish(false)
            }
        }
    }

    /// Spawn `rt daemon logs --no-open` detached, capturing its output for
    /// the failure alert. Uses the installed CLI at ~/.local/bin/rt (the dev
    /// app's source wrapper, or the prod binary), else this bundle's own
    /// embedded rt, else a login-shell PATH lookup.
    ///
    /// Logdy stays running in the background after this method returns;
    /// it's killed only if the spawned rt is signalled OR the rt-tray app
    /// group is terminated.
    private func spawnRtDaemonLogs() -> (Process, CapturedOutput)? {
        let home = AppHome.current
        let candidates = [
            "\(home)/.local/bin/rt",
            Bundle.main.bundlePath + "/Contents/MacOS/rt",
        ]
        let rtBin = candidates.first { FileManager.default.isExecutableFile(atPath: $0) }

        let task = Process()
        if let rtBin = rtBin {
            task.executableURL = URL(fileURLWithPath: rtBin)
            task.arguments = LogViewerLaunch.rtArguments
        } else {
            task.executableURL = URL(fileURLWithPath: "/bin/zsh")
            task.arguments = ["-lc", LogViewerLaunch.loginShellCommand]
            TrayLog.warn("no rt binary found in known locations; falling back to PATH lookup")
        }
        guard let captured = TrayLog.spawnLoggedCapturing(task, label: "rt daemon logs") else { return nil }
        let now = Date()
        logdySpawnedAt = now
        logdySpawnedDay = Self.dayString(for: now)
        return (task, captured)
    }

    private func forgetLogdySpawn() {
        logdySpawnedAt = nil
        logdySpawnedDay = nil
    }

    /// Open whichever crash/panic log is actually current (S029). Neither
    /// `daemon-stderr.log` (native panic capture, written by the TS daemon
    /// and the dev daemon shim) nor `tray-crash.log` (this app's own signal
    /// handler, `installTrayCrashHandlers`) is date-rotated on the writer
    /// side within this job's write fence, so a months-old panic can sit in
    /// either file forever. Reading `resolveCurrentCrashLogPath` gates each
    /// candidate on its mtime being newer than the relevant process's start
    /// time, so a stale leftover never passes for "the current crash" --
    /// falling back to Finder on the logs directory when neither qualifies.
    @objc private func openCrashLog() {
        guard let path = resolveCurrentCrashLogPath() else {
            NSWorkspace.shared.open(URL(fileURLWithPath: AppHome.current + "/.mattstack/rt/logs"))
            return
        }
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    private func resolveCurrentCrashLogPath() -> String? {
        let logDir = AppHome.current + "/.mattstack/rt/logs"
        let fm = FileManager.default

        func freshMtime(_ path: String, after cutoff: Date?) -> Date? {
            guard let attrs = try? fm.attributesOfItem(atPath: path),
                  let mtime = attrs[.modificationDate] as? Date else { return nil }
            if let cutoff, mtime <= cutoff { return nil }
            return mtime
        }

        var candidates: [(path: String, mtime: Date)] = []
        let daemonStderr = logDir + "/daemon-stderr.log"
        // freshMtime's `after` cutoff is a no-op when nil (nothing to compare
        // against), so without a known daemon-start time it would accept ANY
        // existing daemon-stderr.log -- including a stale crash left over
        // from a much earlier daemon run. Require the cutoff before this
        // candidate is even considered.
        if let daemonStartedAt = lastKnownDaemonStartedAt,
           let mtime = freshMtime(daemonStderr, after: daemonStartedAt) {
            candidates.append((daemonStderr, mtime))
        }
        let trayCrash = logDir + "/tray-crash.log"
        if let mtime = freshMtime(trayCrash, after: appLaunchedAt) {
            candidates.append((trayCrash, mtime))
        }
        return candidates.max(by: { $0.mtime < $1.mtime })?.path
    }

    @objc private func checkForUpdates() {
        updater.checkForUpdatesFromMenu()
    }

    @objc @MainActor private func showProcessPanel() {
        if processPopover == nil {
            let popover = NSPopover()
            popover.contentSize = NSSize(width: 900, height: 600)
            let controller = ProcessPanelController()
            popover.contentViewController = NSHostingController(rootView: ProcessPanelView(controller: controller))
            popover.behavior = .transient
            processPopover = popover
            processPopoverPolling = WindowScopedPolling(window: popover, closing: NSPopover.didCloseNotification,
                                                        start: { controller.startPolling() }, stop: { controller.stopPolling() })
        }

        if let popover = processPopover {
            if popover.isShown {
                popover.performClose(nil)
            } else if let button = statusItem.button {
                NSApp.activate(ignoringOtherApps: true)
                popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
                popover.contentViewController?.view.window?.makeKey()
                processPopoverPolling?.show()
            }
        }
    }

    @objc @MainActor private func detachProcessPanel() {
        processPopover?.performClose(nil)

        if let window = processWindow {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            processWindowPolling?.show()
            return
        }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
            styleMask: [.titled, .closable, .resizable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = "\(Brand.displayName) processes"
        let controller = ProcessPanelController()
        window.contentViewController = NSHostingController(rootView: ProcessPanelView(isDetached: true, controller: controller))
        processWindowPolling = WindowScopedPolling(window: window, closing: NSWindow.willCloseNotification,
                                                   visibilityChanged: NSWindow.didChangeOcclusionStateNotification,
                                                   isVisible: { [weak window] in window?.occlusionState.contains(.visible) ?? false },
                                                   start: { controller.startPolling() }, stop: { controller.stopPolling() })
        // Setting contentViewController shrinks the window to the SwiftUI
        // view's fitting size (its 600x400 minimum); re-apply the intended
        // size after. The autosave name then keeps the user's own size and
        // position across pop-outs, once one exists.
        window.setContentSize(NSSize(width: 1000, height: 700))
        window.center()
        window.setFrameAutosaveName("rt-process-panel")
        window.isReleasedWhenClosed = false
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        processWindow = window
        processWindowPolling?.show()
    }

    @MainActor
    func showWorktreePanel() {
        if let w = worktreeWindow {
            w.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            worktreePolling?.show()
            return
        }
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 780, height: 720),
                         styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        w.title = "Worktrees"
        w.backgroundColor = WT.windowNS
        w.titlebarAppearsTransparent = true
        let controller = WorktreePanelController(rt: rtClient)
        w.contentViewController = NSHostingController(rootView: WorktreePanelView(controller: controller))
        let refresh = NSTitlebarAccessoryViewController()
        refresh.layoutAttribute = .trailing
        let refreshButton = NSHostingView(rootView:
            Button { controller.refresh(userInitiated: true) } label: {
                Image(systemName: "arrow.clockwise").font(.system(size: 13, weight: .medium))
            }
            .buttonStyle(.borderless)
            .help("Refresh")
            .padding(.horizontal, 10))
        refreshButton.frame = NSRect(x: 0, y: 0, width: 36, height: 28)
        refresh.view = refreshButton
        w.addTitlebarAccessoryViewController(refresh)
        // Same shrink-to-fitting-size trap as `detachProcessPanel`.
        w.setContentSize(NSSize(width: 780, height: 720))
        w.center()
        w.setFrameAutosaveName("rt-worktree-panel")
        w.isReleasedWhenClosed = false
        // The panel's hosting view outlives the window, so its onDisappear never fires on close.
        NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification, object: w, queue: .main) { _ in
            MainActor.assumeIsolated { WorktreeReviewWindow.shared.close() }
        }
        let polling = WindowScopedPolling(window: w, closing: NSWindow.willCloseNotification,
                                          visibilityChanged: NSWindow.didChangeOcclusionStateNotification,
                                          isVisible: { [weak w] in w?.occlusionState.contains(.visible) ?? false },
                                          start: { controller.startPolling() }, stop: { controller.stopPolling() })
        worktreePolling = polling
        worktreeWindow = w
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        polling.show()
    }

    private static func applyWorktreesBadge(_ item: NSMenuItem?, _ counts: TriageCounts?) {
        item?.badge = TriageMenu.badge(counts).map { NSMenuItemBadge(count: $0) }
    }

    /// Never awaited by the menu build: the menu opens with the last known
    /// count and is retitled in place if the query lands while it is open.
    @MainActor
    private func refreshTriageCount() {
        Task { [weak self] in
            guard let self else { return }
            let p = await self.daemonClient.queryTriage()
            await MainActor.run {
                guard let counts = p?.data?.counts else { return }
                self.triageCounts = counts
                Self.applyWorktreesBadge(self.worktreesMenuItem, counts)
            }
        }
    }

    // MARK: - Auto-Update

    @MainActor
    private func setupAutoUpdate() {
        updater.onUpdateAvailable = { version in
            // UpdaterController always dispatches this callback on the main
            // queue, so bridge synchronously rather than hopping via Task.
            MainActor.assumeIsolated {
                TrayState.shared.updateAvailable = version.isEmpty ? nil : version
            }
        }
        updater.onUpdateInstallingChanged = { [weak self] installing in
            self?.updateInstalling = installing
        }
        updater.openWindows = { [weak self] in
            MainActor.assumeIsolated { self?.restorableWindowsOpen() ?? [] }
        }
        let notifications = notificationManager
        updater.onUpdateHeld = { version, hold in
            MainActor.assumeIsolated {
                TrayState.shared.updateAvailable = version
            }
            notifications.fireAppUpdate(UpdateNotice.waiting(version: version, hold: hold))
        }
        if let version = updater.takeInstalledVersion() {
            TrayLog.info("update installed", ["version": version])
            notificationManager.fireAppUpdate(UpdateNotice.installed(version: version))
            reopen(updater.takeWindowsToReopen())
        }
    }

    @MainActor
    private func restorableWindowsOpen() -> Set<RestorableWindow> {
        func open(_ w: NSWindow?) -> Bool { w.map { $0.isVisibleOrAppHidden || $0.isMiniaturized } ?? false }
        var windows = Set<RestorableWindow>()
        if open(mattstackWindow?.window) { windows.insert(.main) }
        if coordinator?.isSettingsWindowOpen == true { windows.insert(.settings) }
        if open(worktreeWindow) { windows.insert(.worktreePanel) }
        if open(processWindow) { windows.insert(.processPanel) }
        return windows
    }

    @MainActor
    private func reopen(_ reopening: (windows: [RestorableWindow], inFront: Bool)) {
        let windows = reopening.windows
        guard !windows.isEmpty else { return }
        // Each show below activates the app; put back whatever had focus.
        let front = reopening.inFront ? nil : NSWorkspace.shared.frontmostApplication
        defer {
            if let front, front.processIdentifier != ProcessInfo.processInfo.processIdentifier {
                DispatchQueue.main.async { front.activate() }
            }
        }
        TrayLog.info("reopening windows after update", ["windows": windows.map(\.rawValue).joined(separator: ",")])
        for window in windows {
            switch window {
            case .main: showMattstackWindow()
            case .settings: coordinator?.showSettings()
            case .worktreePanel: showWorktreePanel()
            case .processPanel: detachProcessPanel()
            }
        }
    }

    // MARK: - Polling

    private func startPolling() {
        statusTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            Task { await self?.refreshStatus() }
            Task { await self?.refreshDeck() }
        }

        // Off until the first answer, so one lost to a daemon still starting is asked for again soon.
        helpTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.refreshHelpAvailability() }
        }
        MainActor.assumeIsolated { refreshHelpAvailability() }

        notificationTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            Task { await self?.drainPendingNotifications() }
        }
    }

    private var isRefreshing = false
    private var isRefreshingDeck = false
    /// A restart's own refresh that arrived mid-poll; the poll runs once more.
    private var deckRefreshQueued = false
    private var consecutiveStatusFailures = 0
    /// Stamped whenever `setHealth(.starting)` runs. `.starting` has no
    /// natural "it failed" signal of its own -- unlike `.down`, which the
    /// failed-poll count already demotes into -- so this is what lets
    /// `refreshStatus` recognize a launch or restart that never came back
    /// (S026) instead of leaving the tray yellow forever.
    private var startingSince: Date?
    /// Derived from the last successful poll's `uptime`; used to tell a
    /// stale crash/log artifact from a current one (S029) without needing
    /// to touch the daemon-side writer.
    private var lastKnownDaemonStartedAt: Date?
    /// When this tray last spawned `rt daemon logs`, and the calendar day it
    /// did so on -- nil whenever logdy wasn't spawned by this tray instance
    /// (see `isLogdyStale`, S080).
    @MainActor private var logViewerLaunching = false
    private var logdySpawnedAt: Date?
    private var logdySpawnedDay: String?

    /// Main-actor so `isRefreshing` and all menu/UI mutations are serialized;
    /// the daemon queries themselves still run off-main across the awaits.
    @MainActor
    private func refreshStatus() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }

        guard let status = await daemonClient.queryTrayStatus() else {
            consecutiveStatusFailures += 1

            if currentHealth == .starting {
                // `.starting` has no bounded fallback of its own (S026): a
                // daemon that's crash-looping, parked on a flavor mismatch,
                // or stuck in Login Items "requiresApproval" would otherwise
                // never demote out of the yellow "starting…" state, since
                // every poll failure short-circuited here unconditionally.
                // Expire it after ~30s (or 3 failed polls, whichever comes
                // first at the 10s poll interval) and fall through to the
                // normal down-state handling below, which also recomputes
                // needsApproval.
                let elapsed = startingSince.map { Date().timeIntervalSince($0) } ?? .infinity
                guard elapsed >= 30 || consecutiveStatusFailures >= 3 else { return }
                TrayLog.warn("daemon still unreachable after starting; marking down", [
                    "elapsedSeconds": Int(elapsed), "failures": consecutiveStatusFailures,
                ])
                setHealth(.down)
                return
            }

            // A single missed poll is usually a transient daemon stall, not an
            // outage — hold the last known state and only go red on the second
            // consecutive miss.
            guard consecutiveStatusFailures >= 2 else { return }
            if currentHealth != .down {
                TrayLog.warn("daemon unreachable, marking down", ["failures": consecutiveStatusFailures])
            }
            setHealth(.down)
            return
        }
        if consecutiveStatusFailures >= 2 {
            TrayLog.info("daemon reachable again", ["failures": consecutiveStatusFailures])
        }
        consecutiveStatusFailures = 0

        var health: DaemonHealth = status.pendingNotifications > 0 ? .warning : .healthy

        // Phase 2 health level: a degraded/unhealthy daemon-reported level
        // outranks the local heuristics above — it names the actual failing
        // subsystem instead of leaving the operator to guess from a color.
        var failingSubsystem: String?
        if let level = status.healthLevel, level != "ok" {
            health = .degraded
            failingSubsystem = status.healthReasons.first ?? level
        }

        lastKnownDaemonStartedAt = Date().addingTimeInterval(-Double(status.uptime) / 1000)

        currentHealth = health
        updateMenuBarTitle(status: health)
        TrayState.shared.health = health
        if let failingSubsystem {
            TrayState.shared.statusText = DaemonStatusLines.degraded(failingSubsystem)
        } else {
            TrayState.shared.statusText = DaemonStatusLines.running(pid: status.pid, uptime: formatUptime(status.uptime))
        }
        // The daemon being reachable only proves the daemon's own agent is
        // approved — another registered agent (deck) can still be pending.
        startLoginItemRead()

        updateReadyHeld(status.readyHeld)

        await refreshBootDiagnostics()
    }

    /// Persisted so a tray relaunch does not re-announce a hold the operator
    /// has already seen; the notifier's re-arm interval, not a restart, is what
    /// brings a standing hold back.
    private static let readyHeldLedgerKey = "readyHeldLedger"

    /// Badge the held repos and announce the ones not yet announced (RT-98).
    @MainActor
    private func updateReadyHeld(_ held: [ReadyHeldRepo]) {
        TrayState.shared.readyHeldRepos = held

        let defaults = UserDefaults.standard
        let stored = defaults.dictionary(forKey: Self.readyHeldLedgerKey) as? [String: Date] ?? [:]
        let outcome = ReadyHeldNotifier.decide(held: held, ledger: stored, now: Date())
        defaults.set(outcome.ledger, forKey: Self.readyHeldLedgerKey)

        for repo in outcome.notify {
            TrayLog.warn("worktree ready ladder held pending approval", [
                "repo": repo.label, "hash": repo.hash,
            ])
            notificationManager.fireReadyHeld(repo)
        }
    }

    /// Last-crash reason and boot verdict (S026) — a separate
    /// query from the main status poll since this data only lives on the
    /// `ping` reply (see `DaemonClient.querySupervision`), not `tray:status`.
    /// Best-effort: a nil result just means the tray menu shows no boot info,
    /// same as before this feature existed.
    ///
    /// Main-actor because the `TrayState.shared` writes below publish into
    /// SwiftUI: without the annotation this non-isolated async body runs on
    /// the cooperative pool (SE-0338) even when called from a main-actor
    /// caller, and the off-main `objectWillChange` drove `NSOutlineView
    /// reloadData` on a pool thread — a recurring SIGABRT in AppKit's
    /// layout engine.
    @MainActor
    private func refreshBootDiagnostics() async {
        guard let supervision = await daemonClient.querySupervision() else { return }
        let now = Date()
        if let (verdict, reason) = bootVerdict(from: supervision, now: now) {
            TrayState.shared.bootVerdict = verdict
            TrayState.shared.lastCrashReason = reason
        } else {
            TrayState.shared.bootVerdict = nil
            TrayState.shared.lastCrashReason = supervision.lastExit?.reason
        }
    }

    private func drainPendingNotifications() async {
        guard let events = await daemonClient.fetchNotifications() else { return }
        for event in events {
            notificationManager.fire(event)
        }
    }

    // MARK: - Notifications Setup

    private func setupNotifications() {
        if LaunchPrompts.asksAtLaunch(setupFinished: SetupSession.isFinished) {
            notificationManager.requestPermission()
        }
        notificationManager.registerCategories()
    }

    // MARK: - Tray Server (receives daemon pushes)

    private func setupTrayServer() {
        TrayServer.shared.onNotification = { [weak self] event in
            self?.notificationManager.fire(event)
        }
        TrayServer.shared.daemonLifecycle = daemonLifecycle
        TrayServer.shared.start()
    }

    // MARK: - Keyboard Conflict

    private func checkMissionControlConflict() {
        guard !MissionControlCheck.hasShownNotification else { return }
        guard MissionControlCheck.isControlUpBoundToMissionControl() else { return }

        TrayLog.info("Mission Control has Control+Up bound -- firing keyboard-conflict notification")

        let content = UNMutableNotificationContent()
        content.title = "Keyboard Shortcut Conflict"
        content.body = "Control+Up is reserved by Mission Control. rt needs this key for navigation."
        content.sound = nil
        content.categoryIdentifier = "keyboard_conflict"
        NotificationManager.playSound(for: "keyboard_conflict")

        let request = UNNotificationRequest(
            identifier: "rt-keyboard-conflict",
            content: content,
            trigger: nil
        )
        UNUserNotificationCenter.current().add(request)
    }

    @objc private func showKeyboardConflictWindow() {
        if let window = keyboardConflictWindow {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        let window = NSWindow(
            contentRect: .zero,
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "\(Brand.displayName) -- Keyboard Shortcut Conflict"
        let hostingController = NSHostingController(rootView: KeyboardConflictView())
        window.contentViewController = hostingController

        // Let SwiftUI determine the content size, then position
        let fittingSize = hostingController.view.fittingSize
        window.setContentSize(fittingSize)

        if let screen = NSScreen.main {
            let visibleFrame = screen.visibleFrame
            let x = visibleFrame.midX - fittingSize.width / 2
            let y = visibleFrame.maxY - (visibleFrame.height * 0.17) - fittingSize.height
            window.setFrameOrigin(NSPoint(x: x, y: y))
        } else {
            window.center()
        }
        window.isReleasedWhenClosed = false
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        keyboardConflictWindow = window
    }

    // MARK: - Helpers

    private func formatUptime(_ ms: Int) -> String {
        let seconds = ms / 1000
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        let remainingMinutes = minutes % 60
        return "\(hours)h \(remainingMinutes)m"
    }
}

extension AppDelegate: NSMenuDelegate {
    /// The documented hook for mutating a menu's contents right before
    /// AppKit shows it -- rebuilds the tray menu fresh every open the same
    /// way `menuWillOpen` would, just earlier in the show sequence.
    func menuNeedsUpdate(_ menu: NSMenu) {
        // AppKit delivers menu-delegate callbacks on the main thread.
        MainActor.assumeIsolated {
            if menu === NSApp.helpMenu { refreshHelpAvailability() } else { rebuildTrayMenu(menu) }
        }
    }
}

extension AppDelegate: NSMenuItemValidation {
    /// The tray menu sets its update item by hand (it does not autoenable);
    /// the app menu's copy is validated here so both read the same state.
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        guard menuItem.action == #selector(checkForUpdates) else { return true }
        return MainActor.assumeIsolated {
            menuItem.title = trayUpdateMenuTitle
            return canCheckForUpdates
        }
    }
}

extension AppDelegate: VersionProviding {
    /// `build` is the numeric CFBundleVersion L4 writes — major*1e6 +
    /// minor*1e3 + patch (e.g. 2.8.0 → 2008000) — never a string; a
    /// non-numeric or missing value reads as 0, but never silently: a build
    /// pipeline that regresses to a dotted string should show up in logs,
    /// not just as a suspiciously-always-0 build number.
    func versionInfo() -> VersionInfo {
        let raw = Bundle.main.infoDictionary?["CFBundleVersion"] as? String
        let build = raw.flatMap(Int.init) ?? {
            TrayLog.warn("CFBundleVersion not numeric", ["value": raw ?? "(missing)"])
            return 0
        }()
        return VersionInfo(version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "dev",
                           build: build,
                           flavor: BundleFlavor.isDevBuild ? "dev" : "prod",
                           path: Bundle.main.bundlePath)
    }
}

// MARK: - Types

enum DaemonHealth {
    case healthy    // Green dot — daemon running, all good
    case starting   // Yellow dot — daemon is starting/restarting
    case warning    // Orange dot — running but has pending notifications
    case degraded   // Pink dot — daemon reports health.level != "ok" (a named subsystem cause, not a guess)
    case down       // Red dot — daemon not reachable
    case unknown    // Grey dot — initial state before first poll
}

/// Classifies a `SupervisionInfo` reading into one of the two verdicts
/// observable while the daemon is still answering `ping` (a successful
/// `querySupervision` already proves it's alive and serving) -- mirrors
/// `classifyDaemonStatus`'s crash-looping/boot-failed branches in
/// `lib/daemon-status.ts` at the same n=3-within-5-minutes threshold as
/// `isCrashLooping` (`lib/daemon/supervision-state.ts`). The third named
/// verdict, "alive but not serving", only applies once `ping` itself fails
/// (see `setHealth`'s `.down` branch) and so can't be reached here.
private func bootVerdict(from info: SupervisionInfo, now: Date) -> (verdict: String, reason: String)? {
    let windowMs: Double = 5 * 60_000
    let floorMs = now.timeIntervalSince1970 * 1000 - windowMs
    let recentCount = info.recentFailures.filter { Double($0.at) > floorMs }.count

    if recentCount >= 3 {
        let reason = info.lastExit?.kind == "boot-failed"
            ? (info.lastExit?.reason ?? "unknown")
            : (info.recentFailures.last?.reason ?? "unknown")
        return ("crash-looping", reason)
    }
    if info.lastExit?.kind == "boot-failed" {
        return ("boot-failed", info.lastExit?.reason ?? "unknown")
    }
    return nil
}

final class WindowOpenBridge: WindowOpening, @unchecked Sendable {
    weak var appDelegate: AppDelegate?
    func open(url: String) async -> Bool {
        let defaults = UserDefaults.standard
        let enabled = defaults.object(forKey: "MSShellHandoff") == nil || defaults.bool(forKey: "MSShellHandoff")
        guard enabled, let u = URL(string: url), let request = OpenLink.request(fromHTTPS: u) else { return false }
        return await MainActor.run { [weak appDelegate] () -> Task<Bool, Never>? in
            guard let model = appDelegate?.windowModel else { return nil }
            return Task { await model.open(request) }
        }?.value ?? false
    }
}

struct DaemonStatus {
    let pid: Int
    let uptime: Int
    let memoryUsage: Int
    let watchedRepos: Int
    let cacheEntries: Int
    let portsCached: Int
    let portsByRepo: [String: Int]
    let pendingNotifications: Int
    let lastRefresh: Int?
    /// "ok" / "degraded" / "unhealthy", nil if the daemon didn't report one.
    let healthLevel: String?
    let healthReasons: [String]
    /// Repos whose team `ready` ladder is held pending approval (RT-98).
    let readyHeld: [ReadyHeldRepo]
}
