package store

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"nyx.sovereign/core/nyxd/internal/pqcrypto"
)

// AuditEntry is one link in the SHA3-512 tamper-evident Sentinel audit chain.
type AuditEntry struct {
	Seq          int64  `json:"seq"`
	Timestamp    int64  `json:"timestamp"`
	Actor        string `json:"actor"`
	Action       string `json:"action"`
	Target       string `json:"target,omitempty"`
	Decision     string `json:"decision"`
	Detail       string `json:"detail,omitempty"`
	PrevSHA3_512 string `json:"prevSha3_512"`
	EntrySHA3    string `json:"entrySha3_512"`
	Signature    string `json:"signature,omitempty"` // ML-DSA-87 signature over EntrySHA3
}

// MemoryDoc is a human-readable Markdown memory item indexed for English + CJK search.
type MemoryDoc struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Scope     string   `json:"scope"` // "owner" | "project:<id>"
	Tags      []string `json:"tags,omitempty"`
	Content   string   `json:"content"`
	UpdatedAt int64    `json:"updatedAt"`
}

// MemoryHit is a ranked search result from the inverted word + CJK bigram index.
type MemoryHit struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Scope     string   `json:"scope"`
	Tags      []string `json:"tags,omitempty"`
	Score     float64  `json:"score"`
	Snippet   string   `json:"snippet"`
	UpdatedAt int64    `json:"updatedAt,omitempty"`
}

// MemoryRevision records an append-only snapshot of a memory create, edit, delete, or rollback (P6).
type MemoryRevision struct {
	RevID     string     `json:"revId"`
	DocID     string     `json:"docId"`
	Action    string     `json:"action"` // "save" | "delete" | "rollback"
	Actor     string     `json:"actor"`
	Snapshot  *MemoryDoc `json:"snapshot,omitempty"`
	Timestamp int64      `json:"timestamp"`
}

// OwnerPreferences stores synced UI aesthetic, Nyx living orb settings, and trusted 1st-party prompt customization.
type OwnerPreferences struct {
	NyxName        string            `json:"nyxName"`
	Theme          string            `json:"theme"`      // "auto" | "dark" | "light"
	Size           string            `json:"size"`       // "small" | "normal" | "large" | "huge"
	Accent         string            `json:"accent"`     // old-film colorway key
	SyncAccent     bool              `json:"syncAccent"` // sync UI accent to Nyx's orb color
	Look           map[string]string `json:"look"`       // shape, color, accessory, customImage
	CustomPrompt   string            `json:"customPrompt,omitempty"`
	CodingPrompt   string            `json:"codingPrompt,omitempty"`
	SecurityPrompt string            `json:"securityPrompt,omitempty"`
	UpdatedAt      int64             `json:"updatedAt"`
}

type sealedStoreEnvelope struct {
	NyxSealed string `json:"nyxSealed"`
	Blob      string `json:"blob"`
}

var (
	reMemoryID  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
	reSessionID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$`)
)

const auditRingCap = 128

// Store manages atomic JSON state files, Markdown memories, and the SHA3-512 + ML-DSA-87 audit chain.
type Store struct {
	mu          sync.RWMutex
	homeDir     string
	stateDir    string
	sessionsDir string
	memoryDir   string
	auditPath   string
	revPath     string
	signer      *pqcrypto.Signer
	vault       *pqcrypto.Vault

	auditSeq    int64
	auditHead   string
	recentAudit []AuditEntry // O(1) tail ring cache (oldest..newest, up to auditRingCap)
	prefsCache  *OwnerPreferences
	memories    map[string]MemoryDoc
	revisions   []MemoryRevision
	invIndex    map[string]map[string]int // token -> docID -> freq
	docLen      map[string]int            // docID -> token count (for BM25 normalization)
	totalDocLen int
}

const genesisHash = "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"

func Open(homeDir string, signer *pqcrypto.Signer) (*Store, error) {
	stateDir := filepath.Join(homeDir, "state")
	sessionsDir := filepath.Join(stateDir, "sessions")
	memoryDir := filepath.Join(homeDir, "memory")
	for _, dir := range []string{homeDir, stateDir, sessionsDir, memoryDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
	}
	s := &Store{
		homeDir:     homeDir,
		stateDir:    stateDir,
		sessionsDir: sessionsDir,
		memoryDir:   memoryDir,
		auditPath:   filepath.Join(stateDir, "audit_chain.jsonl"),
		revPath:     filepath.Join(stateDir, "memory_revisions.jsonl"),
		signer:      signer,
		auditHead:   genesisHash,
		recentAudit: make([]AuditEntry, 0, auditRingCap),
		memories:    make(map[string]MemoryDoc),
		invIndex:    make(map[string]map[string]int),
		docLen:      make(map[string]int),
	}
	if err := s.loadAuditHead(); err != nil {
		return nil, err
	}
	if err := s.loadMemories(); err != nil {
		return nil, err
	}
	if err := s.loadRevisions(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) HomeDir() string  { return s.homeDir }
func (s *Store) StateDir() string { return s.stateDir }

// AttachVault enables transparent AES-256-GCM + HKDF-SHA3-512 encryption at rest for state JSON files,
// memory documents, and memory revisions while seamlessly reading any legacy plaintext files on live upgrades.
func (s *Store) AttachVault(v *pqcrypto.Vault) error {
	s.mu.Lock()
	s.vault = v
	s.prefsCache = nil
	s.memories = make(map[string]MemoryDoc)
	s.revisions = nil
	s.invIndex = make(map[string]map[string]int)
	s.docLen = make(map[string]int)
	s.totalDocLen = 0
	err1 := s.loadMemories()
	err2 := s.loadRevisions()
	s.mu.Unlock()
	if err1 != nil {
		return err1
	}
	return err2
}

// Reload re-reads the audit chain head, Markdown memories, and memory revision history from disk after restore.
func (s *Store) Reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.auditSeq = 0
	s.auditHead = genesisHash
	s.recentAudit = s.recentAudit[:0]
	s.prefsCache = nil
	s.memories = make(map[string]MemoryDoc)
	s.revisions = nil
	s.invIndex = make(map[string]map[string]int)
	s.docLen = make(map[string]int)
	s.totalDocLen = 0
	if err := s.loadAuditHead(); err != nil {
		return err
	}
	if err := s.loadMemories(); err != nil {
		return err
	}
	return s.loadRevisions()
}

// SaveJSON writes an arbitrary state object atomically (temp + fsync + rename, mode 0600).
func (s *Store) SaveJSON(name string, v any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveJSONLocked(name, v)
}

func (s *Store) saveJSONLocked(name string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	outBytes := data
	if s.vault != nil {
		sealed, err := s.vault.SealBytes("state:"+name, data)
		if err != nil {
			return err
		}
		envBytes, err := json.MarshalIndent(sealedStoreEnvelope{
			NyxSealed: "v4-pq",
			Blob:      base64.StdEncoding.EncodeToString(sealed),
		}, "", "  ")
		if err != nil {
			return err
		}
		outBytes = envBytes
	}
	path := filepath.Join(s.stateDir, name)
	rnd, _ := pqcrypto.RandomHex(6)
	tmp := path + ".tmp-" + rnd
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(outBytes, '\n')); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) unsealIfNeeded(purpose string, raw []byte) ([]byte, error) {
	if bytes.Contains(raw, []byte(`"nyxSealed"`)) {
		var env sealedStoreEnvelope
		if json.Unmarshal(raw, &env) == nil && env.NyxSealed == "v4-pq" && env.Blob != "" {
			if s.vault == nil {
				return nil, errors.New("store: encrypted state requires attached Vault v4-PQ")
			}
			blob, err := base64.StdEncoding.DecodeString(env.Blob)
			if err != nil {
				return nil, fmt.Errorf("store: corrupt sealed envelope (%s): %w", purpose, err)
			}
			return s.vault.UnsealBytes(purpose, blob)
		}
	}
	return raw, nil
}

// LoadJSON reads a state JSON file into dst (transparently decrypting sealed v4-pq envelopes or legacy plaintext).
// Returns (false, nil) if not present yet.
func (s *Store) LoadJSON(name string, dst any) (bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	raw, err := os.ReadFile(filepath.Join(s.stateDir, name))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	plain, err := s.unsealIfNeeded("state:"+name, raw)
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(plain, dst); err != nil {
		return false, err
	}
	return true, nil
}

// SaveSessionShard atomically persists one chat session in `state/sessions/<id>.json` (compact JSON, v4-pq sealed)
// without rewriting any other session or blocking unrelated store reads while marshaling.
func (s *Store) SaveSessionShard(id string, v any) error {
	id = strings.TrimSpace(id)
	if !reSessionID.MatchString(id) {
		return errors.New("store: invalid session shard id")
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	s.mu.RLock()
	vault := s.vault
	sessDir := s.sessionsDir
	s.mu.RUnlock()

	outBytes := data
	if vault != nil {
		sealed, err := vault.SealBytes("state:session:"+id, data)
		if err != nil {
			return err
		}
		envBytes, err := json.Marshal(sealedStoreEnvelope{
			NyxSealed: "v4-pq",
			Blob:      base64.StdEncoding.EncodeToString(sealed),
		})
		if err != nil {
			return err
		}
		outBytes = envBytes
	}
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		return err
	}
	path := filepath.Join(sessDir, id+".json")
	rnd, _ := pqcrypto.RandomHex(6)
	tmp := path + ".tmp-" + rnd
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(outBytes, '\n')); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

func (s *Store) ListSessionShardIDs() ([]string, error) {
	s.mu.RLock()
	sessDir := s.sessionsDir
	s.mu.RUnlock()
	entries, err := os.ReadDir(sessDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		id := strings.TrimSuffix(e.Name(), ".json")
		if reSessionID.MatchString(id) {
			out = append(out, id)
		}
	}
	return out, nil
}

func (s *Store) LoadSessionShard(id string, dst any) (bool, error) {
	id = strings.TrimSpace(id)
	if !reSessionID.MatchString(id) {
		return false, errors.New("store: invalid session shard id")
	}
	s.mu.RLock()
	sessDir := s.sessionsDir
	raw, err := os.ReadFile(filepath.Join(sessDir, id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		s.mu.RUnlock()
		return false, nil
	}
	if err != nil {
		s.mu.RUnlock()
		return false, err
	}
	plain, err := s.unsealIfNeeded("state:session:"+id, raw)
	s.mu.RUnlock()
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(plain, dst); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Store) DeleteSessionShard(id string) error {
	id = strings.TrimSpace(id)
	if !reSessionID.MatchString(id) {
		return errors.New("store: invalid session shard id")
	}
	s.mu.RLock()
	sessDir := s.sessionsDir
	s.mu.RUnlock()
	err := os.Remove(filepath.Join(sessDir, id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s *Store) loadAuditHead() error {
	f, err := os.Open(s.auditPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	s.recentAudit = s.recentAudit[:0]
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e AuditEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			return fmt.Errorf("store: corrupt audit chain line: %w", err)
		}
		s.auditSeq = e.Seq
		s.auditHead = e.EntrySHA3
		s.recentAudit = append(s.recentAudit, e)
		if len(s.recentAudit) > auditRingCap {
			s.recentAudit = s.recentAudit[len(s.recentAudit)-auditRingCap:]
		}
	}
	return sc.Err()
}

func computeAuditDigest(e AuditEntry) string {
	canonical := fmt.Sprintf("%d|%d|%s|%s|%s|%s|%s|%s",
		e.Seq, e.Timestamp, e.Actor, e.Action, e.Target, e.Decision, e.Detail, e.PrevSHA3_512)
	return pqcrypto.Sum512Hex([]byte(canonical))
}

// AppendAudit appends a SHA3-512-chained, ML-DSA-87-signed record to audit_chain.jsonl.
func (s *Store) AppendAudit(actor, action, target, decision, detail string) (AuditEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := AuditEntry{
		Seq:          s.auditSeq + 1,
		Timestamp:    time.Now().UnixMilli(),
		Actor:        actor,
		Action:       action,
		Target:       target,
		Decision:     decision,
		Detail:       detail,
		PrevSHA3_512: s.auditHead,
	}
	e.EntrySHA3 = computeAuditDigest(e)
	if s.signer != nil {
		sig, err := s.signer.Sign([]byte(e.EntrySHA3))
		if err != nil {
			return AuditEntry{}, err
		}
		e.Signature = sig
	}
	raw, err := json.Marshal(e)
	if err != nil {
		return AuditEntry{}, err
	}
	f, err := os.OpenFile(s.auditPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return AuditEntry{}, err
	}
	if _, err := f.Write(append(raw, '\n')); err != nil {
		_ = f.Close()
		return AuditEntry{}, err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return AuditEntry{}, err
	}
	if err := f.Close(); err != nil {
		return AuditEntry{}, err
	}
	s.auditSeq = e.Seq
	s.auditHead = e.EntrySHA3
	s.recentAudit = append(s.recentAudit, e)
	if len(s.recentAudit) > auditRingCap {
		s.recentAudit = s.recentAudit[len(s.recentAudit)-auditRingCap:]
	}
	return e, nil
}

// VerifyAuditChain verifies every SHA3-512 link and ML-DSA-87 signature in audit_chain.jsonl.
func (s *Store) VerifyAuditChain() (int, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	f, err := os.Open(s.auditPath)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	prev := genesisHash
	count := 0
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e AuditEntry
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			return count, fmt.Errorf("corrupt audit entry at #%d: %w", count+1, err)
		}
		if e.Seq != int64(count+1) {
			return count, fmt.Errorf("audit sequence gap at #%d (got %d)", count+1, e.Seq)
		}
		if e.PrevSHA3_512 != prev {
			return count, fmt.Errorf("audit prev hash mismatch at #%d", e.Seq)
		}
		want := computeAuditDigest(e)
		if !pqcrypto.EqualConstantTime(want, e.EntrySHA3) {
			return count, fmt.Errorf("audit SHA3-512 tamper detected at #%d", e.Seq)
		}
		if s.signer != nil && e.Signature != "" {
			if err := pqcrypto.VerifyMLDSA87(s.signer.PublicKeyBase64(), []byte(e.EntrySHA3), e.Signature); err != nil {
				return count, fmt.Errorf("audit ML-DSA-87 signature invalid at #%d", e.Seq)
			}
		}
		prev = e.EntrySHA3
		count++
	}
	return count, sc.Err()
}

// RecentAudit returns the last limit entries from the audit chain (newest first).
// Served in O(1) from the in-memory ring cache whenever limit <= auditRingCap.
func (s *Store) RecentAudit(limit int) ([]AuditEntry, error) {
	return s.RecentAuditLite(limit, true)
}

// RecentAuditLite returns the last limit entries (newest first), optionally stripping large ML-DSA-87
// base64 signatures (~4.6 KB each) for snappy UI summary views while keeping EntrySHA3 & chain integrity intact.
func (s *Store) RecentAuditLite(limit int, includeSignatures bool) ([]AuditEntry, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if limit <= 0 {
		limit = 50
	}
	if limit <= len(s.recentAudit) || int64(len(s.recentAudit)) >= s.auditSeq {
		n := len(s.recentAudit)
		if n > limit {
			n = limit
		}
		out := make([]AuditEntry, n)
		for i := 0; i < n; i++ {
			e := s.recentAudit[len(s.recentAudit)-1-i]
			if !includeSignatures {
				e.Signature = ""
			}
			out[i] = e
		}
		return out, nil
	}
	f, err := os.Open(s.auditPath)
	if errors.Is(err, os.ErrNotExist) {
		return []AuditEntry{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var all []AuditEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e AuditEntry
		if json.Unmarshal([]byte(line), &e) == nil {
			if !includeSignatures {
				e.Signature = ""
			}
			all = append(all, e)
		}
	}
	if len(all) > limit {
		all = all[len(all)-limit:]
	}
	for i, j := 0, len(all)-1; i < j; i, j = i+1, j-1 {
		all[i], all[j] = all[j], all[i]
	}
	return all, nil
}

// Tokenize produces lowercase ASCII/Unicode words AND CJK bigrams/unigrams for fast indexed EN+中文 recall.
func Tokenize(text string) []string {
	var tokens []string
	var latin strings.Builder
	var cjk []rune

	flushLatin := func() {
		if latin.Len() >= 2 {
			tokens = append(tokens, latin.String())
		}
		latin.Reset()
	}
	flushCJK := func() {
		if len(cjk) == 1 {
			tokens = append(tokens, string(cjk[0]))
		} else if len(cjk) > 1 {
			for i := 0; i < len(cjk)-1; i++ {
				tokens = append(tokens, string(cjk[i:i+2]))
			}
		}
		cjk = cjk[:0]
	}

	for _, r := range text {
		switch {
		case unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul):
			flushLatin()
			cjk = append(cjk, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_':
			flushCJK()
			latin.WriteRune(unicode.ToLower(r))
		default:
			flushLatin()
			flushCJK()
		}
	}
	flushLatin()
	flushCJK()
	return tokens
}

func (s *Store) loadMemories() error {
	entries, err := os.ReadDir(s.memoryDir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.memoryDir, e.Name()))
		if err != nil {
			continue
		}
		docID := strings.TrimSuffix(e.Name(), ".json")
		plain, err := s.unsealIfNeeded("memory:"+docID, raw)
		if err != nil {
			continue
		}
		var doc MemoryDoc
		if json.Unmarshal(plain, &doc) == nil && doc.ID != "" {
			s.memories[doc.ID] = doc
			s.indexDocLocked(doc)
		}
	}
	return nil
}

func (s *Store) indexDocLocked(doc MemoryDoc) {
	// Remove previous postings & length contribution for doc.ID
	if prevLen, ok := s.docLen[doc.ID]; ok {
		s.totalDocLen -= prevLen
		delete(s.docLen, doc.ID)
	}
	for tok, postings := range s.invIndex {
		delete(postings, doc.ID)
		if len(postings) == 0 {
			delete(s.invIndex, tok)
		}
	}
	allText := doc.Title + "\n" + strings.Join(doc.Tags, " ") + "\n" + doc.Content
	toks := Tokenize(allText)
	s.docLen[doc.ID] = len(toks)
	s.totalDocLen += len(toks)
	for _, tok := range toks {
		if s.invIndex[tok] == nil {
			s.invIndex[tok] = make(map[string]int)
		}
		s.invIndex[tok][doc.ID]++
	}
}

func (s *Store) loadRevisions() error {
	f, err := os.Open(s.revPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		plain, err := s.unsealIfNeeded("memory-rev", []byte(line))
		if err != nil {
			continue
		}
		var rev MemoryRevision
		if json.Unmarshal(plain, &rev) == nil && rev.RevID != "" {
			s.revisions = append(s.revisions, rev)
		}
	}
	return sc.Err()
}

func (s *Store) appendRevisionLocked(docID, action, actor string, snap *MemoryDoc) error {
	rnd, _ := pqcrypto.RandomHex(6)
	var cp *MemoryDoc
	if snap != nil {
		d := *snap
		d.Tags = append([]string(nil), snap.Tags...)
		cp = &d
	}
	rev := MemoryRevision{
		RevID:     "rev_" + rnd,
		DocID:     docID,
		Action:    action,
		Actor:     actor,
		Snapshot:  cp,
		Timestamp: time.Now().UnixMilli(),
	}
	raw, err := json.Marshal(rev)
	if err != nil {
		return err
	}
	outLine := raw
	if s.vault != nil {
		sealed, serr := s.vault.SealBytes("memory-rev", raw)
		if serr != nil {
			return serr
		}
		outLine, err = json.Marshal(sealedStoreEnvelope{
			NyxSealed: "v4-pq",
			Blob:      base64.StdEncoding.EncodeToString(sealed),
		})
		if err != nil {
			return err
		}
	}
	f, err := os.OpenFile(s.revPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(outLine, '\n')); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	s.revisions = append(s.revisions, rev)
	return nil
}

func (s *Store) SaveMemory(doc MemoryDoc) (MemoryDoc, error) {
	return s.SaveMemoryWithActor(doc, "owner")
}

func (s *Store) SaveMemoryWithActor(doc MemoryDoc, actor string) (MemoryDoc, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if actor == "" {
		actor = "owner"
	}
	if doc.ID == "" {
		rnd, _ := pqcrypto.RandomHex(6)
		doc.ID = "mem_" + rnd
	} else {
		doc.ID = strings.TrimSpace(doc.ID)
		if !reMemoryID.MatchString(doc.ID) {
			return MemoryDoc{}, errors.New("store: invalid memory id (must match [a-zA-Z0-9_-]{1,64})")
		}
	}
	if doc.Scope == "" {
		doc.Scope = "owner"
	}
	doc.UpdatedAt = time.Now().UnixMilli()
	s.memories[doc.ID] = doc
	s.indexDocLocked(doc)

	if err := s.writeMemoryFilesLocked(doc); err != nil {
		return doc, err
	}
	_ = s.appendRevisionLocked(doc.ID, "save", actor, &doc)
	return doc, nil
}

func (s *Store) writeMemoryFilesLocked(doc MemoryDoc) error {
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	outBytes := raw
	if s.vault != nil {
		sealed, serr := s.vault.SealBytes("memory:"+doc.ID, raw)
		if serr != nil {
			return serr
		}
		outBytes, err = json.MarshalIndent(sealedStoreEnvelope{
			NyxSealed: "v4-pq",
			Blob:      base64.StdEncoding.EncodeToString(sealed),
		}, "", "  ")
		if err != nil {
			return err
		}
		// Remove legacy plaintext .md shadow file when at-rest Vault encryption is active.
		_ = os.Remove(filepath.Join(s.memoryDir, doc.ID+".md"))
	} else {
		md := fmt.Sprintf("# %s\n\n- ID: `%s`\n- Scope: `%s`\n\n%s\n", doc.Title, doc.ID, doc.Scope, doc.Content)
		_ = os.WriteFile(filepath.Join(s.memoryDir, doc.ID+".md"), []byte(md), 0o600)
	}
	return os.WriteFile(filepath.Join(s.memoryDir, doc.ID+".json"), append(outBytes, '\n'), 0o600)
}

func (s *Store) DeleteMemory(id string) error {
	id = strings.TrimSpace(id)
	if !reMemoryID.MatchString(id) {
		return errors.New("store: invalid memory id")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if prev, ok := s.memories[id]; ok {
		_ = s.appendRevisionLocked(id, "delete", "owner", &prev)
	}
	delete(s.memories, id)
	if prevLen, ok := s.docLen[id]; ok {
		s.totalDocLen -= prevLen
		delete(s.docLen, id)
	}
	for tok, postings := range s.invIndex {
		delete(postings, id)
		if len(postings) == 0 {
			delete(s.invIndex, tok)
		}
	}
	_ = os.Remove(filepath.Join(s.memoryDir, id+".json"))
	_ = os.Remove(filepath.Join(s.memoryDir, id+".md"))
	return nil
}

// ListMemoryRevisions returns append-only memory history newest first (filtered by docID if non-empty).
func (s *Store) ListMemoryRevisions(docID string, limit int) []MemoryRevision {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if limit <= 0 {
		limit = 50
	}
	out := make([]MemoryRevision, 0, min(limit, len(s.revisions)))
	for i := len(s.revisions) - 1; i >= 0 && len(out) < limit; i-- {
		rev := s.revisions[i]
		if docID != "" && rev.DocID != docID {
			continue
		}
		out = append(out, rev)
	}
	return out
}

// RollbackMemory restores any saved or pre-delete memory revision in one click and records an audit trail (P6).
func (s *Store) RollbackMemory(revID, actor string) (MemoryDoc, error) {
	if actor == "" {
		actor = "owner"
	}
	s.mu.Lock()
	var target *MemoryRevision
	for i := range s.revisions {
		if s.revisions[i].RevID == revID {
			cp := s.revisions[i]
			target = &cp
			break
		}
	}
	if target == nil || target.Snapshot == nil {
		s.mu.Unlock()
		return MemoryDoc{}, errors.New("store: memory revision not found")
	}
	restored := *target.Snapshot
	restored.Tags = append([]string(nil), target.Snapshot.Tags...)
	restored.UpdatedAt = time.Now().UnixMilli()
	s.memories[restored.ID] = restored
	s.indexDocLocked(restored)
	if err := s.writeMemoryFilesLocked(restored); err != nil {
		s.mu.Unlock()
		return MemoryDoc{}, err
	}
	_ = s.appendRevisionLocked(restored.ID, "rollback", actor, &restored)
	s.mu.Unlock()

	_, _ = s.AppendAudit(actor, "memory.rollback", restored.ID, "allowed", "restored from "+revID)
	return restored, nil
}

const prefsStateFile = "preferences.json"

func defaultPreferences() OwnerPreferences {
	return OwnerPreferences{
		NyxName:    "Nyx",
		Theme:      "auto",
		Size:       "normal",
		Accent:     "amber",
		SyncAccent: true,
		Look: map[string]string{
			"shape":       "circle",
			"color":       "porcelain",
			"accessory":   "crescent",
			"customImage": "",
		},
	}
}

func clonePrefs(p OwnerPreferences) OwnerPreferences {
	cp := p
	if p.Look != nil {
		cp.Look = make(map[string]string, len(p.Look))
		for k, v := range p.Look {
			cp.Look[k] = v
		}
	}
	return cp
}

func (s *Store) GetPreferences() OwnerPreferences {
	s.mu.RLock()
	if s.prefsCache != nil {
		cp := clonePrefs(*s.prefsCache)
		s.mu.RUnlock()
		return cp
	}
	s.mu.RUnlock()

	def := defaultPreferences()
	var saved OwnerPreferences
	ok, err := s.LoadJSON(prefsStateFile, &saved)
	res := def
	if err == nil && ok {
		res = saved
		if res.NyxName == "" {
			res.NyxName = def.NyxName
		}
		if res.Theme == "" {
			res.Theme = def.Theme
		}
		if res.Size == "" {
			res.Size = def.Size
		}
		if res.Accent == "" {
			res.Accent = def.Accent
		}
		if len(res.Look) == 0 {
			res.Look = def.Look
		}
	}
	s.mu.Lock()
	cp := clonePrefs(res)
	s.prefsCache = &cp
	s.mu.Unlock()
	return res
}

func (s *Store) SavePreferences(prefs OwnerPreferences) (OwnerPreferences, error) {
	def := defaultPreferences()
	if strings.TrimSpace(prefs.NyxName) == "" {
		prefs.NyxName = def.NyxName
	}
	switch prefs.Theme {
	case "auto", "dark", "light":
	default:
		prefs.Theme = "auto"
	}
	switch prefs.Size {
	case "small", "normal", "large", "huge":
	default:
		prefs.Size = "normal"
	}
	if strings.TrimSpace(prefs.Accent) == "" {
		prefs.Accent = def.Accent
	}
	if prefs.Look == nil {
		prefs.Look = def.Look
	}
	// Strictly cap customImage & custom prompt payloads so preferences.json stays lean.
	if img := prefs.Look["customImage"]; len(img) > 160*1024 {
		return OwnerPreferences{}, errors.New("custom avatar image exceeds 160 KiB limit")
	}
	const maxPromptBytes = 32 * 1024
	if len(prefs.CustomPrompt) > maxPromptBytes || len(prefs.CodingPrompt) > maxPromptBytes || len(prefs.SecurityPrompt) > maxPromptBytes {
		return OwnerPreferences{}, errors.New("custom prompt exceeds 32 KiB limit")
	}
	prev := s.GetPreferences()
	prefs.CustomPrompt = strings.TrimSpace(prefs.CustomPrompt)
	prefs.CodingPrompt = strings.TrimSpace(prefs.CodingPrompt)
	prefs.SecurityPrompt = strings.TrimSpace(prefs.SecurityPrompt)
	prefs.UpdatedAt = time.Now().UnixMilli()
	if err := s.SaveJSON(prefsStateFile, prefs); err != nil {
		return OwnerPreferences{}, err
	}
	s.mu.Lock()
	cp := clonePrefs(prefs)
	s.prefsCache = &cp
	s.mu.Unlock()
	if prev.CustomPrompt != prefs.CustomPrompt || prev.CodingPrompt != prefs.CodingPrompt || prev.SecurityPrompt != prefs.SecurityPrompt {
		_, _ = s.AppendAudit("owner", "preferences.prompts_updated", "prompts", "allowed",
			fmt.Sprintf("custom=%dB coding=%dB security=%dB", len(prefs.CustomPrompt), len(prefs.CodingPrompt), len(prefs.SecurityPrompt)))
	}
	return prefs, nil
}

// GetMemory returns a single full MemoryDoc by ID.
func (s *Store) GetMemory(id string) (MemoryDoc, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	doc, ok := s.memories[strings.TrimSpace(id)]
	if !ok {
		return MemoryDoc{}, false
	}
	doc.Tags = append([]string(nil), doc.Tags...)
	return doc, true
}

func (s *Store) ListMemories(scope string) []MemoryDoc {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var out []MemoryDoc
	for _, d := range s.memories {
		if scope == "" || d.Scope == scope {
			out = append(out, d)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out
}

// SearchMemories performs BM25 length-normalized EN + CJK bigram lookup (rune-safe snippets).
func (s *Store) SearchMemories(query, scope string, limit int) []MemoryHit {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if limit <= 0 {
		limit = 10
	}
	qTokens := Tokenize(query)
	if len(qTokens) == 0 {
		return nil
	}
	avgDL := 1.0
	if len(s.memories) > 0 && s.totalDocLen > 0 {
		avgDL = float64(s.totalDocLen) / float64(len(s.memories))
	}
	const k1 = 1.5
	const b = 0.75

	scores := make(map[string]float64)
	matchedTerms := make(map[string]int)
	seenQ := make(map[string]bool)
	for _, tok := range qTokens {
		if seenQ[tok] {
			continue
		}
		seenQ[tok] = true
		postings := s.invIndex[tok]
		if len(postings) == 0 {
			continue
		}
		idf := 1.0 + float64(len(s.memories))/float64(len(postings))
		for docID, tf := range postings {
			doc := s.memories[docID]
			if scope != "" && doc.Scope != scope {
				continue
			}
			dl := float64(s.docLen[docID])
			if dl <= 0 {
				dl = avgDL
			}
			tfNorm := (float64(tf) * (k1 + 1.0)) / (float64(tf) + k1*(1.0-b+b*(dl/avgDL)))
			scores[docID] += tfNorm * idf
			matchedTerms[docID]++
		}
	}
	var hits []MemoryHit
	for docID, base := range scores {
		doc := s.memories[docID]
		bonus := 1.0
		if matchedTerms[docID] == len(seenQ) {
			bonus = 3.0
		}
		snippet := doc.Content
		if runes := []rune(snippet); len(runes) > 220 {
			snippet = string(runes[:220]) + "…"
		}
		hits = append(hits, MemoryHit{
			ID:        doc.ID,
			Title:     doc.Title,
			Scope:     doc.Scope,
			Tags:      append([]string(nil), doc.Tags...),
			Score:     base * bonus,
			Snippet:   snippet,
			UpdatedAt: doc.UpdatedAt,
		})
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score != hits[j].Score {
			return hits[i].Score > hits[j].Score
		}
		return hits[i].ID < hits[j].ID
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	return hits
}
