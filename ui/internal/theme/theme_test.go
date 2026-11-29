package theme

import (
	"image/color"
	"math"
	"strings"
	"testing"

	"charm.land/lipgloss/v2"
)

func TestPaletteMatchesTokenSheet(t *testing.T) {
	want := map[string]string{
		"pink": "#FF6B9D", "mint": "#62E6A8", "coral": "#FF7979", "peach": "#FFB77A",
		"cyan": "#5AAAFF", "lav": "#BD93F9", "text": "#E6E0FF", "dim": "#B4ADD1",
		"bg": "#161224", "selBg": "#37284B", "warnBg": "#2A2033", "panel": "#34304E",
	}
	got := map[string]string{
		"pink": Hex(Pink), "mint": Hex(Mint), "coral": Hex(Coral), "peach": Hex(Peach),
		"cyan": Hex(Cyan), "lav": Hex(Lav), "text": Hex(Text), "dim": Hex(Dim),
		"bg": Hex(Bg), "selBg": Hex(SelBg), "warnBg": Hex(WarnBg), "panel": Hex(Panel),
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %s, want %s", k, got[k], v)
		}
	}
}

func TestSpinnerFrames(t *testing.T) {
	if strings.Join(SpinnerFrames, "") != "⠋⠙⠹⠸⠼⠴⠦⠧⠣⠏" {
		t.Fatalf("frames %q", SpinnerFrames)
	}
}

func TestHuhFormBaseIsThePinkAccentBar(t *testing.T) {
	styles := Huh().Theme(true)
	out := styles.Form.Base.Render("body")
	if !strings.Contains(out, "▌") {
		t.Fatalf("no accent edge in %q", out)
	}
	if strings.ContainsAny(out, "╭╰╮╯─") {
		t.Fatalf("box glyphs survived the bar chrome: %q", out)
	}
	if !strings.Contains(out, "\x1b[38;2;255;107;157m") {
		t.Fatalf("edge is not pink truecolor: %q", out)
	}
	if lipgloss.Width(out) < 6 {
		t.Fatalf("bar block too narrow: %q", out)
	}
}

func TestHuhDestructiveUsesPeachAccents(t *testing.T) {
	styles := HuhDestructive().Theme(true)
	if !strings.Contains(styles.Focused.FocusedButton.Render("no"), "\x1b[48;2;255;183;122m") {
		t.Fatalf("destructive button is not peach: %q", styles.Focused.FocusedButton.Render("no"))
	}
	if !strings.Contains(styles.Form.Base.Render("x"), "\x1b[38;2;255;183;122m") {
		t.Fatalf("destructive edge is not peach")
	}
}

func TestCardWidthIsTheDesignCap(t *testing.T) {
	if CardWidth != 88 {
		t.Fatalf("CardWidth = %d, want 88", CardWidth)
	}
}

func TestPickerTokens(t *testing.T) {
	want := map[string]string{
		"hoverBg": "#2F2A4A", "surface": "#221A35", "blue": "#6B9DFF",
	}
	got := map[string]string{
		"hoverBg": Hex(HoverBg), "surface": Hex(Surface), "blue": Hex(Blue),
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %s, want %s", k, got[k], v)
		}
	}
}

func TestReadableLiftsADarkColorAndLeavesABrightOneAlone(t *testing.T) {
	for _, hex := range []string{"#5E6AD2", "#0F783C", "#1E1E1E", "#95A2B3", "#EB5757"} {
		got := Readable(lipgloss.Color(hex))
		if c := contrast(relLuminance(got), relLuminance(Bg)); c < readableContrast {
			t.Errorf("%s became %s, only %.1f:1 on Bg", hex, Hex(got), c)
		}
	}
	if got := Hex(Readable(lipgloss.Color("#F2C94C"))); got != "#F2C94C" {
		t.Errorf("a color that already reads must not change, got %s", got)
	}
	lifted := Readable(lipgloss.Color("#5E6AD2"))
	r, g, b, _ := lifted.RGBA()
	if !(b > r && b > g) {
		t.Errorf("a lifted indigo must still lean blue, got %s", Hex(lifted))
	}
}

// TestReadableKeepsATrackerColorVivid pins the look Matt picked (2026-11-28):
// mixing Linear's Done indigo toward white faded it to the grey-lavender of
// the dim title beside it, so a lift keeps the hue at full saturation.
func TestReadableKeepsATrackerColorVivid(t *testing.T) {
	if got := Hex(Readable(lipgloss.Color("#5E6AD2"))); got != "#8C98FF" {
		t.Errorf("Done's indigo should lift to the vivid #8C98FF, got %s", got)
	}
	grey := Readable(lipgloss.Color("#1E1E1E"))
	r, g, b, _ := grey.RGBA()
	if r != g || g != b {
		t.Errorf("a grey must lift to a grey, got %s", Hex(grey))
	}
}

// TestTopBarBgIsLighterThanBg pins the direction, not just a value: a dark
// app's content already sits near-black, so the top bar's own rest fill has
// to rise ABOVE the canvas to separate from it, the opposite of GitHub
// Desktop's light-app toolbar, which separates by sinking below its content
// (2026-09-22 correction of an earlier attempt that set TopBarBg darker than
// Bg and merged into it on screen).
func TestTopBarBgIsLighterThanBg(t *testing.T) {
	if relLuminance(TopBarBg) <= relLuminance(Bg) {
		t.Fatalf("TopBarBg (%s, lum %.5f) must be lighter than Bg (%s, lum %.5f)",
			Hex(TopBarBg), relLuminance(TopBarBg), Hex(Bg), relLuminance(Bg))
	}
}

// TestTopBarStateOrdering pins the three top-bar fill states in luminance
// order: an open segment's Surface (merging with the foldout panel it now
// shares a color with) sits below the bar's own rest fill, which sits below
// the bar's own hover fill.
func TestTopBarStateOrdering(t *testing.T) {
	open, rest, hover := relLuminance(Surface), relLuminance(TopBarBg), relLuminance(TopBarHoverBg)
	if !(open < rest) {
		t.Fatalf("open (Surface %s, lum %.5f) must be darker than rest (TopBarBg %s, lum %.5f)",
			Hex(Surface), open, Hex(TopBarBg), rest)
	}
	if !(rest < hover) {
		t.Fatalf("rest (TopBarBg %s, lum %.5f) must be darker than hover (TopBarHoverBg %s, lum %.5f)",
			Hex(TopBarBg), rest, Hex(TopBarHoverBg), hover)
	}
}

func TestDiffTintsSitBetweenBgAndTheirAccent(t *testing.T) {
	for name, c := range map[string]struct{ tint, gutter, accent color.Color }{
		"add": {DiffAddBg, DiffAddGutterBg, Mint},
		"del": {DiffDelBg, DiffDelGutterBg, Coral},
	} {
		if Hex(c.tint) == Hex(Bg) || Hex(c.gutter) == Hex(Bg) {
			t.Fatalf("%s tint collapsed onto Bg", name)
		}
		if dist(c.gutter, Bg) <= dist(c.tint, Bg) {
			t.Fatalf("%s gutter must be one step stronger than its row tint", name)
		}
		if dist(c.gutter, c.accent) >= dist(Bg, c.accent) {
			t.Fatalf("%s gutter must lean toward its accent", name)
		}
	}
}

func dist(a, b color.Color) int {
	ar, ag, ab, _ := a.RGBA()
	br, bg, bb, _ := b.RGBA()
	d := func(x, y uint32) int { v := int(x>>8) - int(y>>8); return v * v }
	return d(ar, br) + d(ag, bg) + d(ab, bb)
}

func TestLightDiffTintsArePaleAndKeepTheirHue(t *testing.T) {
	if Hex(DiffAddBgLight) != "#E5FBF1" || Hex(DiffDelBgLight) != "#FFE9E9" {
		t.Fatalf("light tints %s %s", Hex(DiffAddBgLight), Hex(DiffDelBgLight))
	}
	for name, tint := range map[string]color.Color{"add": DiffAddBgLight, "del": DiffDelBgLight} {
		if c := contrast(relLuminance(Bg), relLuminance(tint)); c < 7 {
			t.Fatalf("%s: dark ink on the light tint is only %.1f:1", name, c)
		}
	}
}

func TestTheLightStaticSetReadsOnWhiteAndOnBg(t *testing.T) {
	for name, c := range map[string]struct {
		tone          color.Color
		white, onDark float64
	}{
		"mint":     {StaticLight.Mint, 3.0, 3.5},
		"peach":    {StaticLight.Peach, 3.0, 3.5},
		"lavender": {StaticLight.Lav, 3.5, 3.5},
		"coral":    {StaticLight.Coral, 3.5, 3.5},
		"cyan":     {StaticLight.Cyan, 3.5, 3.5},
		"quiet":    {StaticLight.Quiet, 4, 4},
	} {
		if got := contrast(relLuminance(c.tone), relLuminance(paper)); got < c.white {
			t.Errorf("light %s on white is %.2f:1, under %.1f:1", name, got, c.white)
		}
		if got := contrast(relLuminance(c.tone), relLuminance(Bg)); got < c.onDark {
			t.Errorf("light %s on Bg is %.2f:1, under %.1f:1", name, got, c.onDark)
		}
	}
}

func TestTheDarkStaticSetIsTheAppsAccentsAndReadsOnBg(t *testing.T) {
	for name, c := range map[string]struct{ tone, app color.Color }{
		"mint": {StaticDark.Mint, Mint}, "peach": {StaticDark.Peach, Peach}, "lavender": {StaticDark.Lav, Lav},
		"coral": {StaticDark.Coral, Coral}, "cyan": {StaticDark.Cyan, Cyan},
	} {
		if Hex(c.tone) != Hex(c.app) {
			t.Errorf("dark %s is %s, want the app's %s", name, Hex(c.tone), Hex(c.app))
		}
		if got := contrast(relLuminance(c.tone), relLuminance(Bg)); got < 4.5 {
			t.Errorf("dark %s on Bg is %.2f:1, under 4.5:1", name, got)
		}
	}
}

func TestTheDarkQuietAndRuleReadOnBgAndStayBelowTheText(t *testing.T) {
	bg := relLuminance(Bg)
	quiet, rule := relLuminance(StaticDark.Quiet), relLuminance(StaticDark.Rule)
	if c := contrast(quiet, bg); c < 5.5 || c > 6.5 {
		t.Errorf("dark quiet on Bg is %.2f:1, want about 6:1", c)
	}
	if c := contrast(rule, bg); c < 3 {
		t.Errorf("dark rule on Bg is %.2f:1, under 3:1", c)
	}
	if rule >= quiet {
		t.Error("the dark rule must sit dimmer than the dark quiet")
	}
	if quiet >= relLuminance(Lav) {
		t.Error("the dark quiet must sit dimmer than the accents beside it")
	}
}

func TestTheStaticSetsHoldTheRuledValues(t *testing.T) {
	for name, c := range map[string]struct {
		tone color.Color
		want string
	}{
		"light mint": {StaticLight.Mint, "#12AB56"}, "light peach": {StaticLight.Peach, "#E17A0D"}, "light lav": {StaticLight.Lav, "#A169FF"},
		"coral": {StaticLight.Coral, "#E0484E"}, "cyan": {StaticLight.Cyan, "#2E86DE"}, "quiet": {StaticLight.Quiet, "#77729A"}, "rule": {StaticLight.Rule, "#736D96"},
	} {
		if Hex(c.tone) != c.want {
			t.Errorf("%s = %s, want %s", name, Hex(c.tone), c.want)
		}
	}
}

func TestStaticPeachIsNotMistakenForStaticCoral(t *testing.T) {
	for set, tones := range map[string]StaticTones{"light": StaticLight, "dark": StaticDark} {
		d := math.Abs(hue(tones.Peach) - hue(tones.Coral))
		if d = math.Min(d, 360-d); d < 25 {
			t.Errorf("%s peach and coral sit %.0f degrees apart: a warning would read as a failure", set, d)
		}
	}
}

func hue(c color.Color) float64 {
	r, g, b, _ := c.RGBA()
	rf, gf, bf := float64(r>>8)/255, float64(g>>8)/255, float64(b>>8)/255
	hi, lo := math.Max(rf, math.Max(gf, bf)), math.Min(rf, math.Min(gf, bf))
	if hi == lo {
		return 0
	}
	var h float64
	switch hi {
	case rf:
		h = math.Mod((gf-bf)/(hi-lo), 6)
	case gf:
		h = (bf-rf)/(hi-lo) + 2
	default:
		h = (rf-gf)/(hi-lo) + 4
	}
	if h *= 60; h < 0 {
		h += 360
	}
	return h
}

func TestStaticRuleReadsOnDarkAndOnLight(t *testing.T) {
	rule := relLuminance(StaticLight.Rule)
	if c := contrast(rule, relLuminance(Bg)); c < 3.5 {
		t.Fatalf("StaticRule on a dark background is %.2f:1, under 3.5:1", c)
	}
	if c := contrast(rule, relLuminance(lipgloss.Color("#FFFFFF"))); c < 4.5 {
		t.Fatalf("StaticRule on a light background is %.2f:1, under 4.5:1", c)
	}
	if contrast(relLuminance(Rule), relLuminance(Bg)) >= contrast(rule, relLuminance(Bg)) {
		t.Fatal("StaticRule must read stronger on dark than Rule does")
	}
}
