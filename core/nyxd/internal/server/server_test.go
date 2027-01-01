package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

func TestHealthDomainAskAndEnrollmentAPI(t *testing.T) {
	dir := t.TempDir()
	srv, err := New(Config{
		HomeDir:      dir,
		PublicDomain: "nyx.example.top",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.egress.Close()

	h := srv.Handler(false)
	adminH := srv.Handler(true)

	// 1. Unauthenticated health returns minimal PQ suite + CSP headers (no internal stats leak)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if rec.Code != 200 {
		t.Fatalf("health status %d", rec.Code)
	}
	if rec.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("missing CSP header")
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("signerKeyId")) || bytes.Contains(rec.Body.Bytes(), []byte("allocMB")) {
		t.Fatalf("unauthenticated /api/v1/health leaked internal telemetry: %s", rec.Body.String())
	}

	// 2. Caddy on_demand_tls ask gate allows ONLY loopback + configured PublicDomain
	reqExt := httptest.NewRequest(http.MethodGet, "/api/address/allowed?domain=nyx.example.top", nil)
	reqExt.RemoteAddr = "198.51.100.9:54321"
	recExt := httptest.NewRecorder()
	h.ServeHTTP(recExt, reqExt)
	if recExt.Code != 403 {
		t.Fatalf("expected 403 for non-loopback /api/address/allowed, got %d", recExt.Code)
	}
	reqOK := httptest.NewRequest(http.MethodGet, "/api/address/allowed?domain=nyx.example.top", nil)
	reqOK.RemoteAddr = "127.0.0.1:54321"
	recOK := httptest.NewRecorder()
	h.ServeHTTP(recOK, reqOK)
	if recOK.Code != 200 {
		t.Fatalf("expected 200 for loopback configured domain, got %d", recOK.Code)
	}
	reqBad := httptest.NewRequest(http.MethodGet, "/api/address/allowed?domain=evil.example", nil)
	reqBad.RemoteAddr = "127.0.0.1:54321"
	recBad := httptest.NewRecorder()
	h.ServeHTTP(recBad, reqBad)
	if recBad.Code != 403 {
		t.Fatalf("expected 403 for unconfigured domain, got %d", recBad.Code)
	}

	// 3. Unauthenticated access to Cairn API MUST return 401
	rec401 := httptest.NewRecorder()
	h.ServeHTTP(rec401, httptest.NewRequest(http.MethodGet, "/api/v1/cairn/projects", nil))
	if rec401.Code != 401 {
		t.Fatalf("expected 401 unauthenticated, got %d", rec401.Code)
	}

	// 4. Issue claim link via admin socket -> inspect -> complete enrollment -> access authed API
	recLink := httptest.NewRecorder()
	adminH.ServeHTTP(recLink, httptest.NewRequest(http.MethodPost, "/api/v1/admin/link", nil))
	if recLink.Code != 200 {
		t.Fatalf("admin link failed: %d %s", recLink.Code, recLink.Body.String())
	}
	var linkResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(recLink.Body.Bytes(), &linkResp)

	inspectBody, _ := json.Marshal(map[string]string{"token": linkResp.Token})
	recIns := httptest.NewRecorder()
	h.ServeHTTP(recIns, httptest.NewRequest(http.MethodPost, "/api/v1/auth/claim/inspect", bytes.NewReader(inspectBody)))
	var insResp struct {
		Secret string `json:"secret"`
	}
	_ = json.Unmarshal(recIns.Body.Bytes(), &insResp)

	totp, err := auth.CurrentTOTP(insResp.Secret, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	compBody, _ := json.Marshal(map[string]string{
		"token": linkResp.Token, "password": "VeryStrongPQPassword!2026", "code": totp, "deviceName": "TestBrowser",
	})
	recComp := httptest.NewRecorder()
	h.ServeHTTP(recComp, httptest.NewRequest(http.MethodPost, "/api/v1/auth/claim/complete", bytes.NewReader(compBody)))
	if recComp.Code != 200 {
		t.Fatalf("claim complete failed: %d %s", recComp.Code, recComp.Body.String())
	}
	cookies := recComp.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("missing session cookie after enrollment")
	}

	// 5. CSRF header check: cookie-authed POST without X-Nyx-CSRF MUST fail with 403!
	reqNoCSRF := httptest.NewRequest(http.MethodPost, "/api/v1/security/audit/verify", nil)
	reqNoCSRF.AddCookie(cookies[0])
	recNoCSRF := httptest.NewRecorder()
	h.ServeHTTP(recNoCSRF, reqNoCSRF)
	if recNoCSRF.Code != 403 {
		t.Fatalf("expected 403 without X-Nyx-CSRF header, got %d", recNoCSRF.Code)
	}

	// Authenticated audit chain verify succeeds with X-Nyx-CSRF: 1
	reqVer := httptest.NewRequest(http.MethodPost, "/api/v1/security/audit/verify", nil)
	reqVer.Header.Set("X-Nyx-CSRF", "1")
	reqVer.AddCookie(cookies[0])
	recVer := httptest.NewRecorder()
	h.ServeHTTP(recVer, reqVer)
	if recVer.Code != 200 {
		t.Fatalf("audit verify failed: %d %s", recVer.Code, recVer.Body.String())
	}

	// Verify state files on disk are sealed with Vault v4-PQ!
	authRaw, _ := os.ReadFile(filepath.Join(dir, "state", "auth.json"))
	if !bytes.Contains(authRaw, []byte(`"nyxSealed": "v4-pq"`)) {
		t.Fatalf("expected state/auth.json to be encrypted at rest, got: %s", string(authRaw))
	}

	// 5b. 24/7 Autonomous mode over HTTP MUST reject unsigned requests (403) and accept real HMAC-SHA-512 device proof!
	reqNoProof := httptest.NewRequest(http.MethodPost, "/api/v1/sentinel/workspace/grant", bytes.NewReader([]byte(`{"sessionId":"main","mode":"autonomous"}`)))
	reqNoProof.Header.Set("X-Nyx-CSRF", "1")
	reqNoProof.AddCookie(cookies[0])
	recNoProof := httptest.NewRecorder()
	h.ServeHTTP(recNoProof, reqNoProof)
	if recNoProof.Code != 403 {
		t.Fatalf("P4 REGRESSION: unsigned 24/7 autonomous grant returned %d instead of 403 (%s)", recNoProof.Code, recNoProof.Body.String())
	}

	// Enrolling a high-risk device approval key MUST fail without step-up TOTP and succeed with valid TOTP!
	reqEnrollNoTOTP := httptest.NewRequest(http.MethodPost, "/api/v1/auth/devices/enroll-approval", bytes.NewReader([]byte(`{}`)))
	reqEnrollNoTOTP.Header.Set("X-Nyx-CSRF", "1")
	reqEnrollNoTOTP.AddCookie(cookies[0])
	recEnrollNoTOTP := httptest.NewRecorder()
	h.ServeHTTP(recEnrollNoTOTP, reqEnrollNoTOTP)
	if recEnrollNoTOTP.Code != 403 {
		t.Fatalf("expected 403 for enroll-approval without step-up TOTP, got %d", recEnrollNoTOTP.Code)
	}

	stepUpTOTP, err := auth.CurrentTOTP(insResp.Secret, time.Now().Add(30*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	enrollBody, _ := json.Marshal(map[string]string{"code": stepUpTOTP})
	reqEnrollDev := httptest.NewRequest(http.MethodPost, "/api/v1/auth/devices/enroll-approval", bytes.NewReader(enrollBody))
	reqEnrollDev.Header.Set("X-Nyx-CSRF", "1")
	reqEnrollDev.AddCookie(cookies[0])
	recEnrollDev := httptest.NewRecorder()
	h.ServeHTTP(recEnrollDev, reqEnrollDev)
	if recEnrollDev.Code != 200 {
		t.Fatalf("enroll device approval failed: %d %s", recEnrollDev.Code, recEnrollDev.Body.String())
	}

	// Verify single-RTT /api/v1/bootstrap returns complete shell hydration state
	reqBoot := httptest.NewRequest(http.MethodGet, "/api/v1/bootstrap", nil)
	reqBoot.AddCookie(cookies[0])
	recBoot := httptest.NewRecorder()
	h.ServeHTTP(recBoot, reqBoot)
	if recBoot.Code != 200 || !bytes.Contains(recBoot.Body.Bytes(), []byte(`"version":"8.0.0"`)) || !bytes.Contains(recBoot.Body.Bytes(), []byte(`"sentinelPolicy"`)) {
		t.Fatalf("bootstrap failed: %d %s", recBoot.Code, recBoot.Body.String())
	}
	var devKeyResp struct {
		DeviceID string `json:"deviceId"`
		KeyB64   string `json:"keyB64"`
	}
	_ = json.Unmarshal(recEnrollDev.Body.Bytes(), &devKeyResp)
	keyBytes, _ := base64.StdEncoding.DecodeString(devKeyResp.KeyB64)

	reqWS := httptest.NewRequest(http.MethodGet, "/api/v1/sentinel/workspace", nil)
	reqWS.AddCookie(cookies[0])
	recWS := httptest.NewRecorder()
	h.ServeHTTP(recWS, reqWS)
	var wsResp struct {
		AutonomousChallengeSHA3 string `json:"autonomousChallengeSha3"`
	}
	_ = json.Unmarshal(recWS.Body.Bytes(), &wsResp)
	tsNow := time.Now().Unix()
	autoSig := pqcrypto.ComputeDeviceHMAC(keyBytes, "AUTONOMOUS", wsResp.AutonomousChallengeSHA3, tsNow)
	grantBody, _ := json.Marshal(map[string]any{
		"sessionId": "main",
		"mode":      "autonomous",
		"proof": map[string]any{
			"deviceId":  devKeyResp.DeviceID,
			"algorithm": "HMAC-SHA-512",
			"timestamp": tsNow,
			"signature": autoSig,
		},
	})
	reqAutoOK := httptest.NewRequest(http.MethodPost, "/api/v1/sentinel/workspace/grant", bytes.NewReader(grantBody))
	reqAutoOK.Header.Set("X-Nyx-CSRF", "1")
	reqAutoOK.AddCookie(cookies[0])
	recAutoOK := httptest.NewRecorder()
	h.ServeHTTP(recAutoOK, reqAutoOK)
	if recAutoOK.Code != 200 {
		t.Fatalf("signed 24/7 autonomous grant failed: %d %s", recAutoOK.Code, recAutoOK.Body.String())
	}

	// 6. Backup export (.nyxpqbak) -> mutate vault -> restore -> vault restored & old session revoked (401)
	// Also verify reserved TOTP key CANNOT be deleted via generic vault API!
	reqDelTOTP := httptest.NewRequest(http.MethodDelete, "/api/v1/vault/NYX_OWNER_TOTP_SECRET", nil)
	reqDelTOTP.Header.Set("X-Nyx-CSRF", "1")
	reqDelTOTP.AddCookie(cookies[0])
	recDelTOTP := httptest.NewRecorder()
	h.ServeHTTP(recDelTOTP, reqDelTOTP)
	if recDelTOTP.Code != 403 {
		t.Fatalf("expected 403 blocking deletion of NYX_OWNER_TOTP_SECRET, got %d", recDelTOTP.Code)
	}

	setBody, _ := json.Marshal(map[string]string{"key": "TEST_PQ_SECRET", "value": "quantum-safe-value"})
	reqSet := httptest.NewRequest(http.MethodPost, "/api/v1/vault/set", bytes.NewReader(setBody))
	reqSet.Header.Set("X-Nyx-CSRF", "1")
	reqSet.AddCookie(cookies[0])
	recSet := httptest.NewRecorder()
	h.ServeHTTP(recSet, reqSet)
	if recSet.Code != 200 {
		t.Fatalf("vault set failed: %d", recSet.Code)
	}

	expBody, _ := json.Marshal(map[string]string{"mode": "scrypt-pq", "passphrase": "an offline passphrase"})
	recExp := httptest.NewRecorder()
	adminH.ServeHTTP(recExp, httptest.NewRequest(http.MethodPost, "/api/v1/backup/export", bytes.NewReader(expBody)))
	if recExp.Code != 200 || recExp.Body.Len() < 64 {
		t.Fatalf("backup export failed: %d len=%d", recExp.Code, recExp.Body.Len())
	}
	archiveBytes := append([]byte(nil), recExp.Body.Bytes()...)

	// Delete the secret after backup
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/v1/vault/TEST_PQ_SECRET", nil)
	reqDel.Header.Set("X-Nyx-CSRF", "1")
	reqDel.AddCookie(cookies[0])
	h.ServeHTTP(httptest.NewRecorder(), reqDel)
	if v := srv.vault.Get("TEST_PQ_SECRET"); v != "" {
		t.Fatalf("secret should be deleted before restore, got %q", v)
	}

	// Restore via admin socket
	recRes := httptest.NewRecorder()
	reqRes := httptest.NewRequest(http.MethodPost, "/api/v1/backup/restore", bytes.NewReader(archiveBytes))
	reqRes.Header.Set("X-Nyx-Passphrase-B64", base64.StdEncoding.EncodeToString([]byte("an offline passphrase")))
	adminH.ServeHTTP(recRes, reqRes)
	if recRes.Code != 200 {
		t.Fatalf("backup restore failed: %d %s", recRes.Code, recRes.Body.String())
	}
	if v := srv.vault.Get("TEST_PQ_SECRET"); v != "quantum-safe-value" {
		t.Fatalf("restored vault missing TEST_PQ_SECRET: val=%q", v)
	}

	// Pre-restore cookie MUST now be rejected with 401!
	reqOld := httptest.NewRequest(http.MethodGet, "/api/v1/vault/keys", nil)
	reqOld.AddCookie(cookies[0])
	recOld := httptest.NewRecorder()
	h.ServeHTTP(recOld, reqOld)
	if recOld.Code != 401 {
		t.Fatalf("expected 401 after restore session revocation, got %d", recOld.Code)
	}

	// 7. Public PQ-signed client downloads manifest & artifact serving
	dlDir := filepath.Join(dir, "downloads")
	sampleAPK := []byte("PK\x03\x04nyx-android-test-payload")
	if err := os.WriteFile(filepath.Join(dlDir, "nyx-android.apk"), sampleAPK, 0o644); err != nil {
		t.Fatal(err)
	}
	recMan := httptest.NewRecorder()
	h.ServeHTTP(recMan, httptest.NewRequest(http.MethodGet, "/api/v1/downloads", nil))
	if recMan.Code != 200 {
		t.Fatalf("downloads manifest failed: %d", recMan.Code)
	}
	var man struct {
		Artifacts    []downloadArtifact `json:"artifacts"`
		SignerPubB64 string             `json:"signerPubB64"`
		Signature    string             `json:"signature"`
	}
	if err := json.Unmarshal(recMan.Body.Bytes(), &man); err != nil {
		t.Fatal(err)
	}
	if len(man.Artifacts) != 1 || man.Artifacts[0].Name != "nyx-android.apk" || man.Artifacts[0].SHA3_512 != pqcrypto.Sum512Hex(sampleAPK) {
		t.Fatalf("unexpected manifest artifacts: %+v", man.Artifacts)
	}
	if man.Signature == "" || man.SignerPubB64 == "" {
		t.Fatal("missing ML-DSA-87 manifest signature")
	}
	recBin := httptest.NewRecorder()
	h.ServeHTTP(recBin, httptest.NewRequest(http.MethodGet, "/downloads/nyx-android.apk", nil))
	if recBin.Code != 200 || recBin.Header().Get("X-Nyx-SHA3-512") != pqcrypto.Sum512Hex(sampleAPK) {
		t.Fatalf("artifact download failed: code=%d hdr=%q", recBin.Code, recBin.Header().Get("X-Nyx-SHA3-512"))
	}

	// 8. Waves 2-4 End-to-End API Checks via Admin Socket: Preferences, Memory Rollback, Browser Take-Over, Skydive Pairing + Esc×2, Pulse/Goals
	prefBody, _ := json.Marshal(map[string]any{
		"nyxName": "Nyx", "theme": "light", "size": "large", "accent": "starlight", "syncAccent": true,
		"look": map[string]string{"shape": "pebble", "color": "starlight", "accessory": "halo"},
	})
	recPref := httptest.NewRecorder()
	adminH.ServeHTTP(recPref, httptest.NewRequest(http.MethodPost, "/api/v1/preferences", bytes.NewReader(prefBody)))
	if recPref.Code != 200 {
		t.Fatalf("preferences save failed: %d %s", recPref.Code, recPref.Body.String())
	}

	// Memory save -> update -> revisions -> rollback
	mem1Body, _ := json.Marshal(map[string]any{"title": "Ops", "content": "v1 content", "scope": "owner"})
	recM1 := httptest.NewRecorder()
	adminH.ServeHTTP(recM1, httptest.NewRequest(http.MethodPost, "/api/v1/memory", bytes.NewReader(mem1Body)))
	var m1 struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(recM1.Body.Bytes(), &m1)
	mem2Body, _ := json.Marshal(map[string]any{"id": m1.ID, "title": "Ops", "content": "v2 overwritten", "scope": "owner"})
	adminH.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/memory", bytes.NewReader(mem2Body)))

	recRevs := httptest.NewRecorder()
	adminH.ServeHTTP(recRevs, httptest.NewRequest(http.MethodGet, "/api/v1/memory/revisions?docId="+m1.ID, nil))
	var revList struct {
		Revisions []struct {
			RevID string `json:"revId"`
		} `json:"revisions"`
	}
	_ = json.Unmarshal(recRevs.Body.Bytes(), &revList)
	if len(revList.Revisions) < 2 {
		t.Fatalf("expected >=2 memory revisions, got %d", len(revList.Revisions))
	}
	rbBody, _ := json.Marshal(map[string]string{"revId": revList.Revisions[len(revList.Revisions)-1].RevID})
	recRb := httptest.NewRecorder()
	adminH.ServeHTTP(recRb, httptest.NewRequest(http.MethodPost, "/api/v1/memory/rollback", bytes.NewReader(rbBody)))
	if recRb.Code != 200 || !bytes.Contains(recRb.Body.Bytes(), []byte("v1 content")) {
		t.Fatalf("memory rollback failed: %d %s", recRb.Code, recRb.Body.String())
	}

	// Browser status & Take-Over toggle
	recBr := httptest.NewRecorder()
	adminH.ServeHTTP(recBr, httptest.NewRequest(http.MethodPost, "/api/v1/browser/takeover", bytes.NewReader([]byte(`{"active":true,"reason":"Owner login"}`))))
	if recBr.Code != 200 || !bytes.Contains(recBr.Body.Bytes(), []byte(`"takeoverRequired":true`)) {
		t.Fatalf("browser takeover toggle failed: %d %s", recBr.Code, recBr.Body.String())
	}

	// Skydive 6-digit pair -> public claim -> heartbeat -> Esc×2 emergency stop!
	recPair := httptest.NewRecorder()
	adminH.ServeHTTP(recPair, httptest.NewRequest(http.MethodPost, "/api/v1/skydive/pair", bytes.NewReader([]byte(`{"label":"Workstation"}`))))
	var pairResp struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(recPair.Body.Bytes(), &pairResp)
	if len(pairResp.Code) != 6 {
		t.Fatalf("expected 6-digit pair code, got %q", pairResp.Code)
	}
	claimBody, _ := json.Marshal(map[string]string{"code": pairResp.Code, "deviceName": "Workstation", "platform": "linux"})
	recClaim := httptest.NewRecorder()
	h.ServeHTTP(recClaim, httptest.NewRequest(http.MethodPost, "/api/v1/skydive/pair/claim", bytes.NewReader(claimBody)))
	if recClaim.Code != 200 {
		t.Fatalf("skydive claim failed: %d %s", recClaim.Code, recClaim.Body.String())
	}
	var claimResp struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	_ = json.Unmarshal(recClaim.Body.Bytes(), &claimResp)

	reqStop := httptest.NewRequest(http.MethodPost, "/api/v1/skydive/agent/emergency-stop", bytes.NewReader([]byte(`{"source":"esc-double-tap"}`)))
	reqStop.Header.Set("Authorization", "Bearer "+claimResp.Token)
	recStop := httptest.NewRecorder()
	h.ServeHTTP(recStop, reqStop)
	if recStop.Code != 200 || !bytes.Contains(recStop.Body.Bytes(), []byte(`"suspended":true`)) {
		t.Fatalf("skydive Esc x2 emergency stop failed: %d %s", recStop.Code, recStop.Body.String())
	}

	// Pulse schedule creation & listing
	recPulse := httptest.NewRecorder()
	adminH.ServeHTTP(recPulse, httptest.NewRequest(http.MethodPost, "/api/v1/pulse/schedules", bytes.NewReader([]byte(`{"title":"Morning Digest","prompt":"Summarize mail","intervalMinutes":1440}`))))
	if recPulse.Code != 200 {
		t.Fatalf("pulse schedule create failed: %d %s", recPulse.Code, recPulse.Body.String())
	}

	// 9. 4-Vendor Code Plans & Kokoro Smart Outbound Proxy API checks
	recPlans := httptest.NewRecorder()
	adminH.ServeHTTP(recPlans, httptest.NewRequest(http.MethodGet, "/api/v1/plans", nil))
	if recPlans.Code != 200 {
		t.Fatalf("plans list failed: %d %s", recPlans.Code, recPlans.Body.String())
	}
	var plansResp struct {
		Plans []struct {
			ID string `json:"id"`
		} `json:"plans"`
	}
	_ = json.Unmarshal(recPlans.Body.Bytes(), &plansResp)
	if len(plansResp.Plans) != 4 {
		t.Fatalf("expected 4 code plan vendors, got %d (%s)", len(plansResp.Plans), recPlans.Body.String())
	}

	recPolGet := httptest.NewRecorder()
	adminH.ServeHTTP(recPolGet, httptest.NewRequest(http.MethodGet, "/api/v1/egress/outbound-policy", nil))
	if recPolGet.Code != 200 || !bytes.Contains(recPolGet.Body.Bytes(), []byte(`"preset:ai"`)) {
		t.Fatalf("outbound-policy GET failed: %d %s", recPolGet.Code, recPolGet.Body.String())
	}

	polBody := `{"enabled":true,"mode":"selective","protocol":"socks5","host":"203.0.113.10","port":1080,"username":"u1","password":"secret-never-echoed","presets":["preset:ai","preset:high-risk"],"blockUdp":true}`
	recPolSet := httptest.NewRecorder()
	adminH.ServeHTTP(recPolSet, httptest.NewRequest(http.MethodPost, "/api/v1/egress/outbound-policy", bytes.NewReader([]byte(polBody))))
	if recPolSet.Code != 200 || !bytes.Contains(recPolSet.Body.Bytes(), []byte(`"passwordSet":true`)) || bytes.Contains(recPolSet.Body.Bytes(), []byte("secret-never-echoed")) {
		t.Fatalf("outbound-policy POST failed or leaked password: %d %s", recPolSet.Code, recPolSet.Body.String())
	}

	// 10. Multi-conversation session list endpoint
	recSessList := httptest.NewRecorder()
	adminH.ServeHTTP(recSessList, httptest.NewRequest(http.MethodGet, "/api/v1/sessions?list=1", nil))
	if recSessList.Code != 200 || !bytes.Contains(recSessList.Body.Bytes(), []byte(`"sessions"`)) {
		t.Fatalf("sessions list failed: %d %s", recSessList.Code, recSessList.Body.String())
	}
}
