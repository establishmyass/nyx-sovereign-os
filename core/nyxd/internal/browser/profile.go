package browser

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const profilesStateFile = "browser_profiles.json"

// FingerprintProfile defines one isolated persistent browser identity backed by
// adryfish/fingerprint-chromium C++ engine flags (Canvas, WebGL, Audio, ClientRects,
// Fonts, Client-Hints/UA, CPU cores, Timezone, Locale, and WebRTC lockdown).
type FingerprintProfile struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Seed         uint32 `json:"seed"`
	Platform     string `json:"platform"` // "windows" | "macos" | "linux"
	Brand        string `json:"brand"`    // "Chrome" | "Edge" | "Opera" | "Vivaldi"
	CPUCores     int    `json:"cpuCores"`
	Timezone     string `json:"timezone"`
	Locale       string `json:"locale"`
	AcceptLang   string `json:"acceptLang"`
	ViewportW    int    `json:"viewportW"`
	ViewportH    int    `json:"viewportH"`
	AutoGeoAlign bool   `json:"autoGeoAlign"`
	CustomProxy  string `json:"customProxy,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
}

type persistedProfiles struct {
	ActiveID string               `json:"activeId"`
	Profiles []FingerprintProfile `json:"profiles"`
}

var reProfileID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$`)

// randomFingerprintSeed generates a positive int32-safe seed [100000, 2147483000]
// so Chromium's C++ base::StringToInt("--fingerprint") never overflows.
func randomFingerprintSeed() uint32 {
	var b [4]byte
	_, _ = rand.Read(b[:])
	raw := binary.BigEndian.Uint32(b[:]) & 0x7fffffff
	return 100000 + (raw % 2147380000)
}

func defaultFingerprintProfile() FingerprintProfile {
	now := time.Now().UnixMilli()
	return FingerprintProfile{
		ID:           "default",
		Name:         "Default Stealth (Windows / Chrome)",
		Seed:         randomFingerprintSeed(),
		Platform:     "windows",
		Brand:        "Chrome",
		CPUCores:     8,
		Timezone:     "America/New_York",
		Locale:       "en-US",
		AcceptLang:   "en-US,en",
		ViewportW:    1366,
		ViewportH:    768,
		AutoGeoAlign: true,
		CreatedAt:    now,
		UpdatedAt:    now,
	}
}

func normalizeProfile(p FingerprintProfile) FingerprintProfile {
	p.ID = strings.TrimSpace(p.ID)
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" {
		p.Name = p.ID
	}
	if p.Seed == 0 || p.Seed > 2147483640 {
		p.Seed = randomFingerprintSeed()
	}
	switch strings.ToLower(strings.TrimSpace(p.Platform)) {
	case "windows", "macos", "linux":
		p.Platform = strings.ToLower(strings.TrimSpace(p.Platform))
	default:
		p.Platform = "windows"
	}
	switch strings.TrimSpace(p.Brand) {
	case "Chrome", "Edge", "Opera", "Vivaldi":
		p.Brand = strings.TrimSpace(p.Brand)
	default:
		p.Brand = "Chrome"
	}
	if p.CPUCores < 2 || p.CPUCores > 32 {
		p.CPUCores = 8
	}
	if strings.TrimSpace(p.Timezone) == "" {
		p.Timezone = "America/New_York"
	}
	if strings.TrimSpace(p.Locale) == "" {
		p.Locale = "en-US"
	}
	if strings.TrimSpace(p.AcceptLang) == "" {
		p.AcceptLang = p.Locale + ",en"
	} else if strings.Contains(p.AcceptLang, ";q=") {
		// fingerprint-chromium maps --accept-lang entries directly into navigator.languages (no ;q= weights).
		parts := strings.Split(p.AcceptLang, ",")
		clean := make([]string, 0, len(parts))
		for _, part := range parts {
			tag, _, _ := strings.Cut(strings.TrimSpace(part), ";")
			if tag != "" {
				clean = append(clean, tag)
			}
		}
		if len(clean) > 0 {
			p.AcceptLang = strings.Join(clean, ",")
		}
	}
	if p.ViewportW < 800 || p.ViewportW > 2560 {
		p.ViewportW = 1366
	}
	if p.ViewportH < 600 || p.ViewportH > 1600 {
		p.ViewportH = 768
	}
	p.CustomProxy = strings.TrimSpace(p.CustomProxy)
	return p
}

// GeoTimezoneLocale aligns C++ browser timezone & locale with the verified outbound proxy exit country,
// preventing the classic IP-vs-timezone mismatch flagged by anti-bot WAFs.
func GeoTimezoneLocale(countryCode string) (tz, locale, acceptLang string, ok bool) {
	switch strings.ToUpper(strings.TrimSpace(countryCode)) {
	case "US":
		return "America/New_York", "en-US", "en-US,en", true
	case "CA":
		return "America/Toronto", "en-CA", "en-CA,en", true
	case "GB", "UK":
		return "Europe/London", "en-GB", "en-GB,en", true
	case "DE":
		return "Europe/Berlin", "de-DE", "de-DE,de,en", true
	case "AT":
		return "Europe/Vienna", "de-AT", "de-AT,de,en", true
	case "CH":
		return "Europe/Zurich", "de-CH", "de-CH,de,en", true
	case "NL":
		return "Europe/Amsterdam", "nl-NL", "nl-NL,nl,en", true
	case "FR":
		return "Europe/Paris", "fr-FR", "fr-FR,fr,en", true
	case "ES":
		return "Europe/Madrid", "es-ES", "es-ES,es,en", true
	case "IT":
		return "Europe/Rome", "it-IT", "it-IT,it,en", true
	case "SE":
		return "Europe/Stockholm", "sv-SE", "sv-SE,sv,en", true
	case "PL":
		return "Europe/Warsaw", "pl-PL", "pl-PL,pl,en", true
	case "JP":
		return "Asia/Tokyo", "ja-JP", "ja-JP,ja,en", true
	case "KR":
		return "Asia/Seoul", "ko-KR", "ko-KR,ko,en", true
	case "SG":
		return "Asia/Singapore", "en-SG", "en-SG,en", true
	case "HK":
		return "Asia/Hong_Kong", "zh-HK", "zh-HK,zh,en", true
	case "TW":
		return "Asia/Taipei", "zh-TW", "zh-TW,zh,en", true
	case "AU":
		return "Australia/Sydney", "en-AU", "en-AU,en", true
	case "NZ":
		return "Pacific/Auckland", "en-NZ", "en-NZ,en", true
	case "BR":
		return "America/Sao_Paulo", "pt-BR", "pt-BR,pt,en", true
	case "IN":
		return "Asia/Kolkata", "en-IN", "en-IN,en", true
	default:
		return "", "", "", false
	}
}

func (m *Manager) loadProfilesLocked() {
	m.profiles = make(map[string]FingerprintProfile)
	if m.store != nil {
		var saved persistedProfiles
		if ok, err := m.store.LoadJSON(profilesStateFile, &saved); err == nil && ok {
			for _, p := range saved.Profiles {
				p = normalizeProfile(p)
				if p.ID != "" {
					m.profiles[p.ID] = p
				}
			}
			if _, ok := m.profiles[saved.ActiveID]; ok {
				m.activeProfileID = saved.ActiveID
			}
		}
	}
	if _, ok := m.profiles["default"]; !ok {
		m.profiles["default"] = defaultFingerprintProfile()
	}
	if m.activeProfileID == "" {
		m.activeProfileID = "default"
	}
	m.saveProfilesLocked()
}

func (m *Manager) saveProfilesLocked() {
	if m.store == nil {
		return
	}
	list := make([]FingerprintProfile, 0, len(m.profiles))
	for _, p := range m.profiles {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].ID == "default" {
			return true
		}
		if list[j].ID == "default" {
			return false
		}
		return list[i].ID < list[j].ID
	})
	_ = m.store.SaveJSON(profilesStateFile, persistedProfiles{
		ActiveID: m.activeProfileID,
		Profiles: list,
	})
}

func (m *Manager) activeProfileLocked() FingerprintProfile {
	p, ok := m.profiles[m.activeProfileID]
	if !ok {
		p = defaultFingerprintProfile()
		m.profiles["default"] = p
		m.activeProfileID = "default"
	}
	return p
}

func (m *Manager) profileDirLocked(id string) string {
	return filepath.Join(m.homeDir, "browser-profiles", id)
}

func (m *Manager) ListProfiles() ([]FingerprintProfile, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := make([]FingerprintProfile, 0, len(m.profiles))
	for _, p := range m.profiles {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].ID == "default" {
			return true
		}
		if list[j].ID == "default" {
			return false
		}
		return list[i].ID < list[j].ID
	})
	return list, m.activeProfileID
}

// The profile methods come in pairs: the plain name is the AI path (refused during Owner Take-Over),
// Owner* is for the owner's own clients.

func (m *Manager) SaveProfile(in FingerprintProfile) (out FingerprintProfile, err error) {
	_, err = m.aiOp(context.Background(), func(context.Context) error {
		out, err = m.saveProfileOp(in, "nyx")
		return err
	})
	return out, err
}

func (m *Manager) OwnerSaveProfile(in FingerprintProfile) (out FingerprintProfile, err error) {
	_, err = m.ownerOp(context.Background(), func(context.Context) error {
		out, err = m.saveProfileOp(in, "owner")
		return err
	})
	return out, err
}

func (m *Manager) SwitchProfile(ctx context.Context, id string) (State, error) {
	return m.aiOp(ctx, func(ctx context.Context) error { return m.switchProfileOp(ctx, id) })
}

func (m *Manager) OwnerSwitchProfile(ctx context.Context, id string) (State, error) {
	return m.ownerOp(ctx, func(ctx context.Context) error { return m.switchProfileOp(ctx, id) })
}

func (m *Manager) RotateSeed(ctx context.Context, id string) (out FingerprintProfile, err error) {
	_, err = m.aiOp(ctx, func(ctx context.Context) error {
		out, err = m.rotateSeedOp(ctx, id, "nyx")
		return err
	})
	return out, err
}

func (m *Manager) OwnerRotateSeed(ctx context.Context, id string) (out FingerprintProfile, err error) {
	_, err = m.ownerOp(ctx, func(ctx context.Context) error {
		out, err = m.rotateSeedOp(ctx, id, "owner")
		return err
	})
	return out, err
}

func (m *Manager) ResetProfileStorage(ctx context.Context, id string) error {
	_, err := m.aiOp(ctx, func(context.Context) error { return m.resetProfileOp(id) })
	return err
}

func (m *Manager) OwnerResetProfileStorage(ctx context.Context, id string) error {
	_, err := m.ownerOp(ctx, func(context.Context) error { return m.resetProfileOp(id) })
	return err
}

func (m *Manager) DeleteProfile(id string) error {
	_, err := m.aiOp(context.Background(), func(context.Context) error { return m.deleteProfileOp(id) })
	return err
}

func (m *Manager) OwnerDeleteProfile(id string) error {
	_, err := m.ownerOp(context.Background(), func(context.Context) error { return m.deleteProfileOp(id) })
	return err
}

func (m *Manager) saveProfileOp(in FingerprintProfile, actor string) (FingerprintProfile, error) {
	id := strings.TrimSpace(in.ID)
	if id == "" {
		id = fmt.Sprintf("prof_%d", time.Now().Unix()%1000000)
	}
	if !reProfileID.MatchString(id) {
		return FingerprintProfile{}, errors.New("browser: profile id must match [a-zA-Z0-9_-]{1,40}")
	}
	in.ID = id
	now := time.Now().UnixMilli()

	m.mu.Lock()
	if prev, existed := m.profiles[id]; existed {
		if in.Seed == 0 {
			in.Seed = prev.Seed
		}
		in.CreatedAt = prev.CreatedAt
	} else {
		in.CreatedAt = now
	}
	p := normalizeProfile(in)
	p.UpdatedAt = now
	m.profiles[p.ID] = p
	m.saveProfilesLocked()
	active := m.activeProfileID == p.ID
	if active {
		cp := p
		m.state.ActiveProfile = &cp
	}
	m.mu.Unlock()
	if active {
		// Stop a running browser so the edited seed, platform, timezone or proxy apply on next launch.
		if m.cdp != nil {
			m.stopOp()
		}
		m.emitState()
	}
	if m.store != nil {
		_, _ = m.store.AppendAudit(actor, "browser.profile_save", p.ID, "allowed", fmt.Sprintf("platform=%s brand=%s seed=%d", p.Platform, p.Brand, p.Seed))
	}
	return p, nil
}

func (m *Manager) switchProfileOp(ctx context.Context, id string) error {
	id = strings.TrimSpace(id)
	m.mu.Lock()
	p, ok := m.profiles[id]
	change := m.activeProfileID != id
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("browser: profile %q not found", id)
	}
	wasRunning := m.cdp != nil
	if change {
		m.stopOp()
	}
	m.mu.Lock()
	if change {
		m.activeProfileID = id
		m.saveProfilesLocked()
	}
	m.state.ActiveProfile = &p
	m.mu.Unlock()
	if wasRunning {
		if err := m.ensureRunningOp(ctx); err != nil {
			return err
		}
	}
	m.emitState()
	return nil
}

func (m *Manager) rotateSeedOp(ctx context.Context, id, actor string) (FingerprintProfile, error) {
	m.mu.Lock()
	if strings.TrimSpace(id) == "" {
		id = m.activeProfileID
	}
	p, ok := m.profiles[id]
	if !ok {
		m.mu.Unlock()
		return FingerprintProfile{}, fmt.Errorf("browser: profile %q not found", id)
	}
	oldSeed := p.Seed
	for p.Seed == oldSeed {
		p.Seed = randomFingerprintSeed()
	}
	p.UpdatedAt = time.Now().UnixMilli()
	m.profiles[id] = p
	m.saveProfilesLocked()
	active := m.activeProfileID == id
	if active {
		cp := p
		m.state.ActiveProfile = &cp
	}
	m.mu.Unlock()
	if active {
		wasRunning := m.cdp != nil
		m.stopOp()
		if wasRunning {
			_ = m.ensureRunningOp(ctx)
		}
		m.emitState()
	}
	if m.store != nil {
		_, _ = m.store.AppendAudit(actor, "browser.rotate_seed", id, "allowed", fmt.Sprintf("seed=%d", p.Seed))
	}
	return p, nil
}

func (m *Manager) resetProfileOp(id string) error {
	m.mu.Lock()
	if strings.TrimSpace(id) == "" {
		id = m.activeProfileID
	}
	_, ok := m.profiles[id]
	active := m.activeProfileID == id
	dir := m.profileDirLocked(id)
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("browser: profile %q not found", id)
	}
	if active {
		m.stopOp()
		m.emitState()
	}
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("browser: could not clear profile storage: %w", err)
	}
	return os.MkdirAll(filepath.Join(dir, "xdg"), 0o700)
}

func (m *Manager) deleteProfileOp(id string) error {
	id = strings.TrimSpace(id)
	if id == "" || id == "default" {
		return errors.New("browser: cannot delete default profile")
	}
	m.mu.Lock()
	_, ok := m.profiles[id]
	active := m.activeProfileID == id
	m.mu.Unlock()
	if !ok {
		return fmt.Errorf("browser: profile %q not found", id)
	}
	if active {
		m.stopOp()
	}
	m.mu.Lock()
	if active {
		m.activeProfileID = "default"
		def := m.activeProfileLocked()
		m.state.ActiveProfile = &def
	}
	delete(m.profiles, id)
	m.saveProfilesLocked()
	dir := m.profileDirLocked(id)
	m.mu.Unlock()
	_ = os.RemoveAll(dir)
	m.emitState()
	return nil
}

func resolveEffectiveGeo(prof FingerprintProfile, geoCountry, geoTimezone string) (tz, locale, acceptLang string) {
	tz = prof.Timezone
	locale = prof.Locale
	acceptLang = prof.AcceptLang
	if prof.AutoGeoAlign {
		if geoCountry != "" {
			if gtz, gloc, gacc, ok := GeoTimezoneLocale(geoCountry); ok {
				tz, locale, acceptLang = gtz, gloc, gacc
			}
		}
		if gtz := strings.TrimSpace(geoTimezone); gtz != "" {
			tz = gtz
		}
	}
	return tz, locale, acceptLang
}

// buildLaunchArgs assembles professional C++ fingerprint-chromium + WebRTC/QUIC anti-leak flags.
func buildLaunchArgs(port int, prof FingerprintProfile, profileDir, proxyServer, kernelKind, geoCountry string, headful, noSandbox bool) []string {
	return buildLaunchArgsWithTZ(port, prof, profileDir, proxyServer, kernelKind, geoCountry, "", headful, noSandbox)
}

func buildLaunchArgsWithTZ(port int, prof FingerprintProfile, profileDir, proxyServer, kernelKind, geoCountry, geoTimezone string, headful, noSandbox bool) []string {
	tz, locale, acceptLang := resolveEffectiveGeo(prof, geoCountry, geoTimezone)

	args := []string{
		fmt.Sprintf("--remote-debugging-port=%d", port),
		"--remote-debugging-address=127.0.0.1",
		"--user-data-dir=" + profileDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-sync",
		"--disable-background-networking",
		"--disable-extensions",
		"--disable-component-update",
		"--disable-dev-shm-usage",
		"--disable-blink-features=AutomationControlled",
		"--disable-quic",
		"--dns-prefetch-disable",
		"--webrtc-ip-handling-policy=disable_non_proxied_udp",
		"--force-webrtc-ip-handling-policy",
		"--enforce-webrtc-ip-permission-check",
		"--disable-features=DnsOverHttps,AsyncDns,MediaRouter,DialMediaRouteProvider,NetworkTimeServiceQuerying,OptimizationHints,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater,BackForwardCache",
		fmt.Sprintf("--window-size=%d,%d", prof.ViewportW, prof.ViewportH),
		"--lang=" + locale,
		"--accept-lang=" + acceptLang,
	}
	if !headful {
		args = append(args, "--headless=new", "--disable-gpu")
	} else {
		// In Xvfb software framebuffer mode, disable broken hardware GPU driver probes cleanly while staying headful.
		args = append(args, "--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-webgl", "--ignore-gpu-blocklist")
	}
	if kernelKind == KernelFingerprintChromium {
		taskbarDelta := 40
		switch prof.Platform {
		case "macos":
			taskbarDelta = 28
		case "linux":
			taskbarDelta = 32
		}
		args = append(args,
			fmt.Sprintf("--fingerprint=%d", prof.Seed),
			"--fingerprint-platform="+prof.Platform,
			"--fingerprint-brand="+prof.Brand,
			fmt.Sprintf("--fingerprint-hardware-concurrency=%d", prof.CPUCores),
			fmt.Sprintf("--fingerprint-screen-width=%d", prof.ViewportW),
			fmt.Sprintf("--fingerprint-screen-height=%d", prof.ViewportH+taskbarDelta),
			"--timezone="+tz,
			"--disable-non-proxied-udp",
		)
	}
	effectiveProxy := strings.TrimSpace(prof.CustomProxy)
	if effectiveProxy == "" {
		effectiveProxy = strings.TrimSpace(proxyServer)
	}
	if effectiveProxy != "" {
		args = append(args,
			"--proxy-server="+effectiveProxy,
			// Force even loopback/localhost page fetches through Nyx's SSRF-blocking proxy (blocks localhost SSRF!).
			"--proxy-bypass-list=<-loopback>",
			// Block all local DNS resolution except connecting to Nyx's loopback proxy literal 127.0.0.1.
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
		)
	}
	if noSandbox {
		args = append(args, "--no-sandbox", "--disable-setuid-sandbox")
	}
	args = append(args, "about:blank")
	return args
}
