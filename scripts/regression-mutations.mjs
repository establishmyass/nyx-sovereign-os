// The original defects, one entry per injected change: [file, current text, defective text].
const I = 'core/nyxd/internal/';
const SB = 'core/nyx-sandbox/src/sandbox.rs';
const go = (pkg, name) => ['go', `./internal/${pkg}`, name];

export const MUTATIONS = [
  // Wave 1
  { id: 'P0-01', what: 'host git reads the configuration a worker wrote', test: go('coding', 'TestHostileGitConfigInJobCopyNeverRunsOnHost'), edits: [
    [`${I}coding/gitsafe.go`, `		"--git-dir=" + gitDir,
		"--work-tree=" + workTree,
		"-c", "core.fsmonitor=false",
`, `		"-C", workTree,
`],
    [`${I}coding/gitsafe.go`, `	_, err := runHostGit(cmd)
	return err
}

func isGitName(name string) bool { return strings.EqualFold(name, ".git") }`, `	_, err := runHostGit(cmd)
	if err == nil && strings.HasSuffix(gitDir, ".git") {
		err = exec.Command("git", "init", "-q", strings.TrimSuffix(gitDir, ".git")).Run()
	}
	return err
}

func isGitName(name string) bool { return false }`]] },
  { id: 'P0-02', what: 'sandbox shares the host /tmp', test: ['rust', 'core/nyx-sandbox', 'private_tmp_hides_host_files_and_sockets'], edits: [
    [SB, `        mount_fs("tmpfs", &stage.join(tmp), strict, "size=256m,mode=1777")?;`, `        bind(&Path::new("/").join(tmp), &stage.join(tmp))?;`]] },
  { id: 'P0-02', what: 'Chromium sockets in the shared temp directory', test: go('browser', 'TestRunDirStaysShortAndPrivate'), edits: [
    [`${I}browser/lifecycle.go`, `	return os.MkdirTemp(base, runDirPattern)`, `	return os.MkdirTemp("", runDirPattern)`]] },
  { id: 'P0-06', what: 'restore cuts the upload at 256 MiB', test: go('server', 'TestBackupOver256MiBRoundTrips'), edits: [
    [`${I}server/backup.go`, `http.MaxBytesReader(w, r.Body, limit)`, `io.LimitReader(r.Body, min(limit, 256<<20))`]] },
  { id: 'P0-06', what: 'archive header sizes race with growing files', test: go('pqcrypto', 'TestExportWhileLogsGrowAndFilesVanish'), edits: [
    [`${I}pqcrypto/kem_archive.go`, `	n, err := io.CopyN(tw, in, sf.size)`, `	n, err := io.Copy(tw, in)`]] },
  { id: 'P0-06', what: 'restore merges instead of replacing', test: go('server', 'TestRestoreRemovesLaterChatsAndKeepsProxySettings'), edits: [
    [`${I}pqcrypto/restore.go`, `		if swappable(e.Name()) {
			j.Out = append(j.Out, e.Name())
		}`, `		if swappable(e.Name()) && e.Name() != "state" {
			j.Out = append(j.Out, e.Name())
		}`],
    [`${I}pqcrypto/restore.go`, `		if err := os.Rename(filepath.Join(stage, name), filepath.Join(home, name)); err != nil {`, `		if err := linkTree(filepath.Join(stage, name), filepath.Join(home, name)); err != nil {`]] },
  { id: 'P0-06', what: 'backup bound to a key that stays on the server', test: go('server', 'TestOfflineRecoveryKeyRestoresElsewhere'), edits: [
    [`${I}server/backup.go`, `		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "this mode needs`, `		if body.KEMPublicKeyB64 == "" {
			dk, _ := pqcrypto.LoadOrCreateKEM1024(filepath.Join(s.cfg.HomeDir, ".kem.mlkem1024"))
			ek, err = dk.EncapsulationKey(), nil
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "this mode needs`]] },
  { id: 'P0-06', what: 'CLI keeps a truncated backup', test: ['cli', '', 'TestTruncatedBackupIsNotKept'], edits: [
    ['open/cli/backup.go', `	n, err := io.Copy(tmp, resp.Body)
	if err == nil &&`, `	n, _ := io.Copy(tmp, io.LimitReader(resp.Body, 256<<20))
	if false && err == nil &&`]] },
  { id: 'P0-04', what: 'reading a file does not taint the session', test: go('orchestrator', 'TestUntrustedReadsGateExfiltration'), edits: [
    [`${I}orchestrator/orchestrator.go`, `		if err == nil && !o.isOwnWrite(strArg("path"), string(out)) {`, `		if false {`]] },
  { id: 'P0-04', what: 'Cairn output does not taint the session', test: go('orchestrator', 'TestUntrustedReadsGateExfiltration'), edits: [
    [`${I}orchestrator/orchestrator.go`, `		// Facts quote live targets and scanned repositories, so this is external content like a web page.
		if o.sentinel != nil {`, `		if false {`]] },
  { id: 'P0-05', what: 'aborted upload counts as the end of the file', test: go('drive', 'TestAbortedUploadKeepsOldVersion'), edits: [
    [`${I}drive/upload.go`, `		if err == io.EOF {
			return n, true, nil`, `		if err == io.EOF || err == io.ErrUnexpectedEOF {
			return n, true, nil`],
    [`${I}drive/upload.go`, `ProvenanceExternal, size)`, `ProvenanceExternal, -1)`]] },
  { id: 'P0-05', what: 'oversized upload is cut silently', test: go('drive', 'TestOversizeAndWrongSizeUploads'), edits: [
    [`${I}drive/upload.go`, `http.MaxBytesReader(w, r.Body, maxBytes)`, `io.LimitReader(r.Body, maxBytes)`],
    [`${I}drive/upload.go`, `	if size > maxBytes {`, `	if size = -1; size > maxBytes {`]] },
  ...[['drive', 'drive/drive.go', `		_, err := d.store.LoadJSONStrict(driveIndexFile, &loaded)`, `		_, _ = d.store.LoadJSON(driveIndexFile, &loaded)
		var err error`, 'TestUnreadableIndexIsReportedAndKept'],
  ['mail', 'mail/mail.go', `		if _, err := s.store.LoadJSONStrict(mailStateFile, &loaded); err != nil {`, `		if _, err := s.store.LoadJSON(mailStateFile, &loaded); false {`, 'TestUnreadableMailStateIsReportedAndKept'],
  ['cairn', 'cairn/cairn.go', `		_, err := b.store.LoadJSONStrict(cairnStateFile, &saved)`, `		_, _ = b.store.LoadJSON(cairnStateFile, &saved)
		var err error`, 'TestUnreadableProjectsAreReportedAndKept']].map(([pkg, file, a, b, t]) => (
    { id: 'P0-07', what: `unreadable ${pkg} state is treated as empty`, test: go(pkg, t), edits: [[I + file, a, b]] })),
  { id: 'P0-08', what: 'a torn last audit line stops the start', test: go('store', 'TestTornAuditTailIsQuarantinedAndStoreBoots'), edits: [
    [`${I}store/store.go`, `	for _, p := range []string{s.auditPath, s.revPath} {
		torn, err := repairTornTail(p)`, `	for _, p := range []string{s.revPath} {
		torn, err := repairTornTail(p)`]] },
  { id: 'P0-08', what: 'unsigned audit entries verify', test: go('store', 'TestUnsignedAuditEntryFailsVerification'), edits: [
    [`${I}store/store.go`, `		if s.signer != nil {
			if e.Signature == "" {`, `		if s.signer != nil && e.Signature != "" {
			if e.Signature == "" {`]] },
  { id: 'P0-09', what: 'deleting a running chat leaves its turn without a chat', test: go('orchestrator', 'TestDeletingARunningChatDoesNotBlockAnything'), edits: [
    [`${I}orchestrator/orchestrator.go`, `	if o.sessions[sessionID] != run.sess {
		o.mu.Unlock()
		return nil, false
	}
	msgs := o.toLlmMessages(run.sess)`, `	_ = o.sessions[sessionID].Messages[0]
	msgs := o.toLlmMessages(run.sess)`],
    [`${I}orchestrator/turn.go`, `	if o.sessions[t.sessionID] != s {
		o.mu.Unlock()
		return errChatDeleted
	}
	s.Messages = append(s.Messages, msg)`, `	s.Messages = append(s.Messages, msg)`],
    [`${I}orchestrator/orchestrator.go`, `	if run != nil {
		run.cancel()
	}
	if old != nil {`, `	if old != nil {`]] },
  { id: 'P0-11', what: 'a run is still listed when its final event goes out', test: go('orchestrator', 'TestOverlappingTurnIsRejectedAndReleasedBeforeDone'), edits: [
    [`${I}orchestrator/turn.go`, `		run.cancel()
		o.mu.Lock()
		if o.runs[sessionID] == run {
			delete(o.runs, sessionID)
		}
		o.mu.Unlock()
		close(run.done)
`, `		run.cancel()
		defer func() {
			o.mu.Lock()
			delete(o.runs, sessionID)
			o.mu.Unlock()
			close(run.done)
		}()
`]] },
  { id: 'P0-11', what: 'lost events are not reported on reconnect', test: go('server', 'TestSSEReportsGapsAndReplaysLongTurns'), edits: [
    [`${I}server/server.go`, `	gap := sinceSeq > 0 && (`, `	gap := false && (`]] },
  { id: 'P0-11', what: 'slow clients silently lose events', test: go('server', 'TestSlowClientIsCutOffInsteadOfLosingEvents'), edits: [
    [`${I}server/server.go`, `			if !skipHistory {
				// Dropping`, `			if false {
				// Dropping`]] },
  { id: 'P0-12', what: 'resume skips failed checkpoints and completes the goal', test: go('pulse', 'TestResumeReRunsUnfinishedCheckpoints'), edits: [
    [`${I}pulse/pulse.go`, `		if g.Checkpoints[i].Status != "done" {
			g.Checkpoints[i].Status = "pending"
			open = true
		}`, `		_, open = i, true`],
    [`${I}pulse/pulse.go`, `		if g.Checkpoints[i].Status != "done" {
			nextIdx = i`, `		if g.Checkpoints[i].Status == "pending" {
			nextIdx = i`],
    [`${I}pulse/pulse.go`, ` || doneCount(g) != len(g.Checkpoints) {`, ` {`]] },
  { id: 'P0-13', what: 'two sends deliver two copies', test: go('mail', 'TestConcurrentSendsDeliverOneCopy'), edits: [
    [`${I}mail/mail.go`, `	d.Status = DraftSending
	d.Error = ""`, `	d.Error = ""`]] },
  { id: 'P0-13', what: 'the UI name for "sent" is rejected', test: go('mail', 'TestResolveAcceptsBothNames'), edits: [
    [`${I}mail/mail.go`, `	case "mark_sent", "confirm_sent":`, `	case "mark_sent":`]] },
  { id: 'P0-14', what: 'overlapping turns in one chat', test: go('orchestrator', 'TestOverlappingTurnIsRejectedAndReleasedBeforeDone'), edits: [
    [`${I}orchestrator/orchestrator.go`, `	if live := o.runs[sessionID]; live != nil {`, `	if live := o.runs[sessionID]; false {`]] },
  { id: 'P0-14', what: 'an older snapshot overwrites a newer chat', test: go('orchestrator', 'TestStaleSnapshotNeverReplacesNewerChat'), edits: [
    [`${I}orchestrator/orchestrator.go`, `	if snap.io.deleted || snap.Revision <= snap.io.saved {`, `	if snap.io.deleted {`]] },
  { id: 'P0-15', what: 'an interrupted migration strands the other chats', test: go('orchestrator', 'TestInterruptedLegacyMigrationContinues'), edits: [
    [`${I}orchestrator/orchestrator.go`, `	if o.store.HasMarker(sessionsMigratedMarker) {`, `	if len(o.sessions) > 0 {`]] },
  { id: 'P0-16', what: 'memory changes although the disk failed', test: go('store', 'TestMemoryChangeRollsBackWhenDiskFails'), edits: [
    [`${I}store/store.go`, `	if err := s.writeMemoryFilesLocked(doc); err != nil {
		undo()
		return err
	}`, `	if err := s.writeMemoryFilesLocked(doc); err != nil {
		_ = undo
	}`]] },
  { id: 'P0-16', what: 'damaged notes vanish silently', test: go('store', 'TestDamagedMemoryIsSetAsideAndRecoverable'), edits: [
    [`${I}store/store.go`, `			if rerr := os.Rename(path, quarantine); rerr != nil {`, `			if rerr := error(nil); rerr != nil {`]] },
  { id: 'P0-16', what: 'Safe delete ignores the disk', test: go('safe', 'TestSafeRollsBackWhenDiskFails'), edits: [
    [`${I}safe/safe.go`, `		s.items[id] = prev
		return false, fmt`, `		_ = prev
		return true, nil
		return false, fmt`]] },
  { id: 'P0-16', what: 'mail delete ignores the disk', test: go('mail', 'TestSendNeverStartsIfStateCannotBeSaved'), edits: [
    [`${I}mail/mail.go`, `	if err := s.setDraftLocked(d); err != nil {
		s.mu.Unlock()
		return cur, err
	}
	dial, skipTLS`, `	_ = s.setDraftLocked(d)
	dial, skipTLS`]] },
  { id: 'P0-17', what: 'SHA-512 codes for websites', test: go('safe', 'TestSafeSiteTOTPUsesSHA1AndURIParameters'), edits: [
    [`${I}auth/totp_site.go`, `SiteTOTP{Algorithm: "SHA1", Digits: 6, Period: 30}`, `SiteTOTP{Algorithm: "SHA512", Digits: 6, Period: 30}`]] },

  // Wave 2
  { id: 'P1-01', what: 'leases survive a revocation', test: go('sentinel', 'TestRevokeEndsInFlightLease'), edits: [
    [`${I}sentinel/sentinel.go`, `	g.workScopes = make(map[string]WorkScopeGrant)
	g.taskLeases = make(map[string]TaskLease)
	g.policy = persistedPolicy{Mode: ModeAsk, Up`, `	g.workScopes = make(map[string]WorkScopeGrant)
	g.policy = persistedPolicy{Mode: ModeAsk, Up`]] },
  { id: 'P1-02', what: 'unlimited step-up guesses', test: go('server', 'TestStepUpGuessingIsThrottledOverHTTP'), edits: [
    [`${I}auth/auth.go`, `		s.stepUpFails++
`, ``]] },
  { id: 'P1-03', what: 'export and restore with a session alone', test: go('server', 'TestBackupOverHTTPNeedsStepUpAndTicketsWorkOnce'), edits: [
    [`${I}server/backup.go`, `	if isAdmin {
		return true
	}`, `	if true {
		return true
	}`]] },
  { id: 'P1-04', what: 'AI calls ignore the take-over', test: go('browser', 'TestTakeOverBlocksEveryAIEntrypoint'), edits: [
    [`${I}browser/ops.go`, `	if m.takenOver() {
		return nil, nil, errTakeOver
	}
	return m.begin(ctx, true)`, `	return m.begin(ctx, false)`]] },
  { id: 'P1-05', what: 'take-over waits for the running batch', test: go('browser', 'TestTakeOverInterruptsRunningBatch'), edits: [
    [`${I}browser/ops.go`, `			m.opCancel(errTakeOver)`, `			_ = m.opCancel`]] },
  { id: 'P1-06', what: 'scripts run after a blind fill', test: go('browser', 'TestRealBlindFillNeverReachesTheModel'), edits: [
    [`${I}browser/secrets.go`, `	if m.reachesOp(ctx, marks, doc) {
		return errEvalAfterFill
	}
	if ai {`, `	if ai {`]] },
  { id: 'P1-07', what: 'scope leases dial directly', test: go('egress', 'TestScopeLeaseFollowsOutboundPolicy'), edits: [
    [`${I}egress/egress.go`, `	if !isBlockedInternalHostname(cleanHost) && r.ShouldProxyHost(cleanHost) {`, `	if false {`]] },
  { id: 'P1-08', what: 'an unreadable policy means no proxy', test: go('egress', 'TestUnreadablePolicyBlocksEveryDialerUntilSaved'), edits: [
    [`${I}egress/outbound_policy.go`, `			r.policyErr = "the saved outbound proxy policy cannot be read: " + err.Error()`, ``]] },
  { id: 'P1-09', what: 'the whole host is visible in the sandbox', test: ['rust', 'core/nyx-sandbox', 'root_shows_only_system_directories_and_workspace'], edits: [
    [SB, `    for dir in &layout.masked {`, `    make_dir(&stage.join("home"))?;
    bind(Path::new("/home"), &stage.join("home"))?;
    for dir in &layout.masked {`]] },
  { id: 'P1-10', what: 'address-space limit breaks Go and Node', test: ['rust', 'core/nyx-sandbox', 'go_and_node_run_under_sandbox_limits'], edits: [
    [SB, `        (RLIMIT_DATA, mem_mb.max(256).saturating_mul(1024 * 1024)),`, `        (9, 512 * 1024 * 1024),`]] },
  { id: 'P1-11', what: 'browser archive is used without a check', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/install.sh', `! verify_sha256 "\${FP_TMP}/fp.tar.xz" "$FP_CHROME_SHA256"`, `false`]] },
  { id: 'P1-12', what: '/opt/nyx stays writable for others', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/lib.sh', `  chmod -R go-w "$dir"`, `  :`]] },

  // Wave 3
  { id: 'P1-13', what: 'older image field names are dropped', test: go('llm', 'TestImageBlockAcceptsBothFieldNames'), edits: [
    [`${I}llm/types.go`, `func (b *ImageBlock) UnmarshalJSON(`, `func (b *ImageBlock) unusedUnmarshalJSON(`]] },
  { id: 'P1-16', what: 'an effort change resets routes or limit', test: go('router', 'TestPatchConfigChangesOnlyGivenFields'), edits: [
    [`${I}router/router.go`, `	if dailyLimitUSD != nil {
		next.DailyLimitUSD = *dailyLimitUSD
	}`, `	next.DailyLimitUSD = 0
	if dailyLimitUSD != nil {
		next.DailyLimitUSD = *dailyLimitUSD
	}`]] },
  { id: 'P1-17', what: 'the partial reply is thrown away', test: go('orchestrator', 'TestPartialReplyIsKeptOnStop'), edits: [
    [`${I}orchestrator/turn.go`, `		if text.Len()+thinking.Len() > 0 {`, `		if false {`]] },
  { id: 'P1-18', what: 'the verification command never runs', test: go('orchestrator', 'TestFailedVerificationReplansThenFails'), edits: [
    [`${I}orchestrator/turn.go`, `	if p.VerificationCmd == "" {`, `	if true {`]] },
  { id: 'P1-18', what: 'every step is called done at the end', test: go('orchestrator', 'TestUnreportedStepsAreNotCalledDone'), edits: [
    [`${I}orchestrator/turn.go`, `s.Status, s.Note = "skipped", "no result was reported"`, `s.Status = "done"`]] },
  { id: 'P1-19', what: 'new Claude models get the old thinking format', test: go('llm', 'TestAnthropicThinkingFormatPerModel'), edits: [
    [`${I}llm/anthropic_thinking.go`, `	if usesThinkingBudget(id) {`, `	if usesThinkingBudget(id) || strings.Contains(id, "-5-6") {`]] },
  { id: 'P1-20', what: 'CLIs without image input stay silent', test: go('cliplan', 'TestImagesReachTheCLIOrFailClearly'), edits: [
    [`${I}cliplan/images.go`, `	if acceptsImages(vendor) {
		return nil
	}`, `	if true {
		return nil
	}`]] },
  { id: 'P1-21', what: 'one Codex turn blocks the others', test: go('cliplan', 'TestCodexTurnsRunInParallelAndStopReleasesAtOnce'), edits: [
    [`${I}cliplan/codex_rpc.go`, `	conn, err := m.codexRPC.connect(ctx, bin, env, execDir)`, `	codexTurnLock.Lock()
	defer codexTurnLock.Unlock()
	conn, err := m.codexRPC.connect(ctx, bin, env, execDir)`],
    [`${I}cliplan/codex_rpc.go`, `func (c *codexRPCClient) markUnsupported(`, `var codexTurnLock sync.Mutex

func (c *codexRPCClient) markUnsupported(`]] },
  { id: 'P1-23', what: 'a failed update reports success', test: go('cliplan', 'TestInstallAndUpdateReportFailures'), edits: [
    [`${I}cliplan/cliplan.go`, `	if st, err := m.Install(ctx, vendor); err != nil {
		return st, err
	}`, `	if _, err := m.Install(ctx, vendor); err != nil {
		return m.Status(vendor)
	}`]] },
  { id: 'P1-24', what: 'timeouts kill only the launcher', test: go('cliplan', 'TestTimeoutKillsTheWholeProcessGroup'), edits: [
    [`${I}cliplan/process.go`, `syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)`, `syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)`]] },
  { id: 'P1-25', what: 'no background mail sync', test: go('mail', 'TestBackgroundSyncScheduleAndBackoff'), edits: [
    [`${I}mail/sync.go`, `		if !due || ctx.Err() != nil {`, `		if true || !due {`]] },
  { id: 'P1-26', what: 'a per-run cap counts earlier runs', test: go('pulse', 'TestBudgetsCoverOneRunAndGoalSpendIsCountedOnce'), edits: [
    [`${I}router/router.go`, `{ return sessionID + "#" + runID }`, `{ return sessionID }`]] },
  { id: 'P1-27', what: 'a paused schedule never runs again', test: go('pulse', 'TestPausedScheduleRunsAgainAfterOwnerAction'), edits: [
    [`${I}pulse/pulse.go`, `	if s.LastStatus == "paused_owner" && e.running[s.ID] == nil {`, `	if false {`]] },
  { id: 'P1-28', what: 'a tick waits for its jobs', test: go('pulse', 'TestTickNeverWaitsIsBoundedAndNeverOverlaps'), edits: [
    [`${I}pulse/pulse.go`, `	e.mu.Lock()
	defer e.mu.Unlock()
	if e.stopped || ctx.Err() != nil {
		return
	}
	nowMs`, `	defer e.jobs.Wait()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.stopped || ctx.Err() != nil {
		return
	}
	nowMs`]] },
  { id: 'P1-30', what: 'jobs without a check are called verified', test: go('coding', 'TestJobWithoutVerifyCommandIsUnverified'), edits: [
    [`${I}coding/coding.go`, `	if verifyCmd == "" {
		status = JobUnverified
	} else if`, `	if`]] },
  { id: 'P1-30', what: 'receipts are checked against their own key', test: go('coding', 'TestApplyPatchTrustsOnlyTheServerKey'), edits: [
    [`${I}coding/coding.go`, `VerifyReceiptSignature(e.signer.PublicKeyBase64(), *cp.Receipt, cp.Patch)`, `VerifyReceiptSignature(cp.Receipt.SignerPubB64, *cp.Receipt, cp.Patch)`]] },
  { id: 'P1-31', what: 'a patch for a subfolder is skipped silently', test: go('coding', 'TestApplyPatchToSubfolderOfRepository'), edits: [
    [`${I}coding/gitsafe.go`, `		return runHostGit(hostGit(ctx, gitDir, target, target, append(`, `		top := filepath.Dir(filepath.Dir(target))
		return runHostGit(hostGit(ctx, filepath.Join(top, ".git"), top, target, append(`],
    [`${I}coding/gitsafe.go`, `	if len(bytes.TrimSpace(files)) == 0 {`, `	if false && len(files) == 0 {`],
    [`${I}coding/gitsafe.go`, `	if _, err := apply("--check", "--reverse"); err != nil {`, `	if false {`]] },
  { id: 'P1-32', what: 'a failed command counts as proof', test: go('cairn', 'TestProofNeedsExitZeroAndIndependentRerun'), edits: [
    [`${I}cairn/dispatcher.go`, `ok: res.OK && *res.ExitCode == 0 && !res.TimedOut}`, `ok: true}`]] },
  { id: 'P1-33', what: 'the planner lease has no heartbeat', test: go('cairn', 'TestReasonLeaseIsKeptAliveDuringSlowPlanning'), edits: [
    [`${I}cairn/cairn.go`, `	p.Reason.LastHeartbeatAt = b.nowMs()
	return true`, `	return true`]] },
  { id: 'P1-33', what: 'planner errors are retried without a pause', test: go('cairn', 'TestPlannerErrorsBackOffAndAreRetried'), edits: [
    [`${I}cairn/cairn.go`, `		p.ReasonRetryAt = b.nowMs() + backoff(p.ReasonFailures).Milliseconds()`, `		p.ReasonRetryAt = 0`]] },
  { id: 'P1-34', what: 'granted targets never reach the project', test: go('cairn', 'TestTargetScopeReachesWorkers'), edits: [
    [`${I}cairn/cairn.go`, `	p.TargetScope = clean`, `	_ = clean`]] },
  { id: 'P1-34', what: 'a 24 h grant becomes 1 h', test: go('sentinel', 'TestTargetScopeHonours24Hours'), edits: [
    [`${I}sentinel/sentinel.go`, `		hours = MaxTargetScopeHours
	}`, `		hours = 1
	}`], [`${I}sentinel/sentinel.go`, `const MaxTargetScopeHours = 24`, `const MaxTargetScopeHours = 8`]] },
  { id: 'P1-35', what: 'a share serves the replaced file', test: go('drive', 'TestShareStopsWhenFileChanges'), edits: [
    [`${I}drive/drive.go`, `	if e.SHA3_512 != sh.SHA3_512 || e.SizeBytes != sh.SizeBytes {`, `	if false {`]] },
  { id: 'P1-36', what: 'probing without credentials locks clients out', test: go('drive', 'TestOnlyWrongCredentialsCountAsFailures'), edits: [
    [`${I}drive/webdav.go`, `		if ok {
			d.recordWebDAVFail(remoteIP)
		}`, `		d.recordWebDAVFail(remoteIP)`]] },
  { id: 'P1-36', what: 'MOVE ignores what is at the destination', test: go('drive', 'TestMoveChecks'), edits: [
    [`${I}drive/drive.go`, `		if to.IsDir != from.IsDir {`, `		if _ = from; false {`]] },
  { id: 'P1-37', what: 'Xvfb leaves its lock behind', test: go('browser', 'TestXvfbLockLifecycle'), edits: [
    [`${I}browser/kernel.go`, `		x.proc.terminate(3 * time.Second)
		if xLockOwner(x.num) == x.proc.pid() {`, `		x.proc.terminate(0)
		if false {`]] },
  { id: 'P1-39', what: 'actions go to computers that cannot run them', test: go('skydive', 'TestActionsNeedControlCapability'), edits: [
    [`${I}skydive/control.go`, `	if err := d.checkAction(&act, now); err != nil {
		return DesktopAction{}, err
	}`, ``]] },
  { id: 'P1-40', what: 'a changed stylesheet keeps its old address', test: ['js', 'open/web/tests/build.test.mjs', 'every asset URL'], edits: [
    ['open/web/index.html', `/css/app.css?v=`, `/css/app.css?version=`]] },
  { id: 'P1-41', what: 'phones get every browser frame', test: go('server', 'TestAlertFilterSkipsFramesAndDeltas'), edits: [
    [`${I}server/server.go`, `		if c.alerts && !alert {
			continue
		}`, ``]] },

  // Wave 4
  { id: 'P2-01', what: 'history stops after one page', test: go('store', 'TestMemoryRevisionPaging'), edits: [
    [`${I}store/store.go`, `		if total >= offset && len(out) < limit {`, `		if len(out) < limit {`]] },
  { id: 'P2-05', what: 'notifications are always English', test: ['js', 'open/web/tests/chat.test.mjs', 'notifications follow the language'], edits: [
    ['open/web/js/commander.js', `notifyNativeShell('Nyx', t('notify.replyReady'));`, `notifyNativeShell('Nyx', 'Reply ready');`]] },
  { id: 'P2-06', what: 'a build without a stamp looks clean', test: go('server', 'TestHealthNamesTheBuild'), edits: [
    [`${I}server/server.go`, `{ return BuildDirty != "false" || BuildCommit == "unknown" }`, `{ return false }`]] },
  { id: 'P2-07', what: 'the unit loses its hardening', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/nyxd.service', `LockPersonality=true\n`, ``]] },
  { id: 'P2-07', what: 'kernel settings are not protected', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/nyxd.service', `ProtectKernelTunables=true\n`, ``]] },
  { id: 'P2-07', what: '/sys stays writable although the unit looks right', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/nyxd.service', `BindReadOnlyPaths=/sys\n`, `ReadOnlyPaths=/sys\n`]] },
  { id: 'P2-07', what: 'the sandbox loses the /proc view it needs', test: ['sh', 'deploy/vps/test-lib.sh'], edits: [
    ['deploy/vps/nyxd.service', `BindReadOnlyPaths=/proc:/run/nyx-proc:norbind\n`, ``]] },
  { id: 'P2-08', what: 'the TLS report hides the classical fallback', test: go('pqcrypto', 'TestTLSReportMatchesWhatIsNegotiated'), edits: [
    [`${I}pqcrypto/sign.go`, `ClassicalAllowed: !strict,`, `ClassicalAllowed: false,`]] },
  { id: 'P2-09', what: 'the browser proxy takes anybody', test: go('egress', 'TestBrowserProxyAcceptsOnlyItsOwnUser'), edits: [
    [`${I}egress/outbound_policy.go`, `	if r.browserAuth.Load() && !r.checkLocalProxyAuth(req, "nyx-browser") {`, `	if false {`]] },
  { id: 'P2-10', what: 'responses hold the session hash', test: go('server', 'TestResponsesHoldNoSessionSecrets'), edits: [
    [`${I}server/server.go`, `				"device":        dev.View(),`, `				"device":        dev,`]] },
  { id: 'P2-11', what: 'nested namespaces are allowed', test: ['rust', 'core/nyx-sandbox', 'seccomp_filter_decides_correctly_on_both_architectures'], edits: [
    [SB, `        op(BPF_RET_K, 0, 0, SECCOMP_RET_ENOSYS),`, `        op(BPF_RET_K, 0, 0, 0x7fff_0000),`]] },
  { id: 'P2-12', what: 'Grok comes from an unverified script', test: go('cliplan', 'TestInstallAndUpdateReportFailures'), edits: [
    [`${I}cliplan/cliplan.go`, `		installErr = m.installNpmCLI(installCtx, "@xai-official/grok", "grok", env)`, `		installErr = errors.New("EINTEGRITY: script")`]] },
  { id: 'P2-13', what: 'the approval hides the message body', test: go('mail', 'TestApprovalShowsBodyAndCoversOnlyThatContent'), edits: [
    [`${I}mail/mail.go`, `approvalDetail(d, acc.Email), argsRaw`, `d.Subject, argsRaw`]] },
  { id: 'P2-14', what: 'images stay inside the chat file', test: go('orchestrator', 'TestImagesLeaveTheChatFile'), edits: [
    [`${I}orchestrator/orchestrator.go`, `	if o.store == nil || len(in) == 0 {
		return in, nil
	}
	out := append([]llm.ImageBlock(nil), in...)`, `	if true {
		return in, nil
	}
	out := append([]llm.ImageBlock(nil), in...)`]] },
  { id: 'P2-15', what: 'the router keeps its old settings after a restore', test: go('server', 'TestRestoreReloadsTheRouter'), edits: [
    [`${I}server/backup.go`, `		{"router", s.router.Reload},
`, ``]] },
  { id: 'P2-16', what: 'stopping waits for the workers to finish', test: go('cairn', 'TestStopAndProjectStopCancelWorkers'), edits: [
    [`${I}cairn/dispatcher.go`, `	d.loopOn = false
	d.lifeStop()`, `	d.loopOn = false
	defer d.lifeStop()`]] },
  { id: 'P2-18', what: 'GBK mail is read as UTF-8', test: go('mail', 'TestDecodeCharset'), edits: [
    [`${I}mail/charset.go`, `func decodeCharset(label string, raw []byte) (text string, clean bool) {`, `func decodeCharset(label string, raw []byte) (text string, clean bool) {
	label = "utf-8"`]] },
  { id: 'P2-19', what: 'modern CSS without a fallback', test: ['js', 'open/web/tests/build.test.mjs', 'modern CSS has a fallback'], edits: [
    ['open/web/css/app.css', `@supports not (aspect-ratio`, `@supports (aspect-ratio`]] },
  { id: 'P0-03', what: 'labels fall back to the typed password', test: go('browser', 'TestRealBlindFillNeverReachesTheModel'), edits: [
    [`${I}browser/ai_dom.go`, `    return (out || attr('name')`, `    return (out || el.value || attr('name')`],
    [`${I}browser/ai_dom.go`, `    if (!out && field && el.labels) out`, `    if (false) out`]] },
  { id: 'P2-19', what: 'modern CSS without a fallback', test: ['js', 'open/web/tests/build.test.mjs', 'modern CSS has a fallback'], edits: [
    ['open/web/css/app.css', `@supports not (aspect-ratio`, `@supports (aspect-ratio`]] },
  { id: 'P0-03', what: 'labels fall back to the typed password', test: go('browser', 'TestRealBlindFillNeverReachesTheModel'), edits: [
    [`${I}browser/ai_dom.go`, `    return (out || attr('name')`, `    return (out || el.value || attr('name')`],
    [`${I}browser/ai_dom.go`, `    if (!out && field && el.labels) out`, `    if (false) out`]] },
  { id: 'P0-04', what: 'key presses on a page need no approval', test: go('orchestrator', 'TestPageInputNeedsApprovalAndShowsWhatRuns'), edits: [
    [`${I}orchestrator/orchestrator.go`, `		case "navigate", "scroll", "wait_for", "hover_ref":
		default:`, `		case "navigate", "scroll", "wait_for", "hover_ref", "press_key":
		default:`]] },
  { id: 'P1-22', what: 'a failed model query looks like a live list', test: go('cliplan', 'TestDiscoveryReportsItsSource'), edits: [
    [`${I}cliplan/cliplan.go`, `		models, details, cached, probeErr = m.probeVendorModels(ctx, vendor, bin, env)`, `		models, details, cached, _ = m.probeVendorModels(ctx, vendor, bin, env)`]] },
  { id: 'P1-39', what: 'the screen is still captured after a stop', test: ['rust', 'open/desktop/skydive-agent', 'control_kill_switch_and_suspension_on_a_private_x_server'], edits: [
    ['open/desktop/skydive-agent/src/main.rs', `let frame = if suspended { None } else {`, `let frame = if false { None } else {`]] },
  { id: 'P1-39', what: 'Esc twice does not stop the agent', test: ['rust', 'open/desktop/skydive-agent', 'control_kill_switch_and_suspension_on_a_private_x_server'], edits: [
    ['open/desktop/skydive-agent/src/killswitch.rs', `            self.halted.store(true, Ordering::SeqCst);`, `            self.halted.store(false, Ordering::SeqCst);`]] },
  { id: 'P1-41', what: 'a big event ends the alert stream', test: ['java', '', 'EventReaderTest'], edits: [
    ['open/android/src/main/java/os/nyx/android/EventReader.java', `            if (lineTooLong) {
                hasData = true;`, `            if (lineTooLong) {
                if (oversized || !hasData) throw new IOException("line too long");
                hasData = true;`]] },
  { id: 'P1-41', what: 'missed alerts are not requested again', test: ['java', '', 'StreamPositionTest'], edits: [
    ['open/android/src/main/java/os/nyx/android/StreamPosition.java', `        if (seq > 0) out.append("&since=").append(seq);`, ``]] },
  { id: 'P2-04', what: 'the page sees a fixed app version', test: ['java', '', 'BridgeTest'], edits: [
    ['open/android/src/main/res/raw/bridge.js', `__NYX_VERSION__`, `6.0.0`]] },
];

// The audited commit, before any fix.
export const WEB_BASE = '0225c9b';

// Web findings and the test that fails on that commit.
export const WEB_TESTS = [
  { id: 'P0-10', name: 'a finished reply stays on screen while and after the saved session loads' },
  { id: 'P0-10', name: 'an approval card appears on the approval event, and goes away once decided' },
  { id: 'P0-11', name: 'a run that ends before its POST is answered does not lock the chat' },
  { id: 'P0-11', name: 'reconnecting after a gap reads the chat again and clears a run the server lost' },
  { id: 'P0-12', name: 'goals and schedules say why they stopped, and Resume asks for the right thing' },
  { id: 'P0-13', name: 'a draft is sent once however often it is clicked, and an uncertain one can be confirmed' },
  { id: 'P1-13', name: 'images are sent as mimeType and dataB64, and Retry sends them again' },
  { id: 'P1-14', name: 'images are sent as mimeType and dataB64, and Retry sends them again' },
  { id: 'P1-15', name: 'each chat keeps its own draft text and images' },
  { id: 'P1-16', name: 'thinking effort and model route are saved independently' },
  { id: 'P1-18', name: 'plan progress, verification and an interrupted reply are shown' },
  { id: 'P1-22', name: 'a model sync says whether the list is live, cached or failed' },
  { id: 'P1-23', name: 'a failed CLI update and a failed sign-out are reported as failures' },
  { id: 'P1-29', name: 'each tab reads only its own data, and history loads page by page' },
  { id: 'P1-38', name: 'a slow Files mount never paints over the view opened after it' },
  { id: 'P1-38', name: 'server events and the cadence switch keep a half-filled schedule form' },
  { id: 'P2-01', name: 'each tab reads only its own data, and history loads page by page' },
  { id: 'P2-02', name: 'quick clicks between investigations end on the last one' },
  { id: 'P2-03', name: 'folders open even when share links cannot be read, and failed deletes are reported' },
  { id: 'P2-17', name: 'uploads only claim success when every file arrived' },
];
