# Publishing ahead of a mattstack release

Some things reach users without a mattstack release: the Fast Browser
extension on the Chrome Web Store, the switchboard relay (it deploys on
every merge to main), and herdr builds (setup installs the newest). The
app's own copies and pins move only with a release, and Macs take days to
update.

Before you publish one of these, read what the latest mattstack release
(`releases/latest` of m4ttstack/mattstack) pins or speaks, and confirm the
change keeps that app working. If it needs a newer app, ship the mattstack
release first and publish after it. Macs that have not updated yet still
meet the change and break until they update, which is accepted only for a
change that cannot wait for them.

A herdr build always works with both the shipped app and the next release:
setup installs the newest build on every Mac, and a release's minimum
build must exist before the release ships.

A cosmetic change is never a reason to publish ahead.
