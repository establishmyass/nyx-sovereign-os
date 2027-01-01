package safe

import (
	"encoding/base64"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"nyx.sovereign/core/nyxd/internal/auth"
	"nyx.sovereign/core/nyxd/internal/pqcrypto"
	"nyx.sovereign/core/nyxd/internal/store"
)

const safeStateFile = "safe_items.json"

type ItemKind string

const (
	KindLogin   ItemKind = "login"
	KindProfile ItemKind = "profile"
	KindCard    ItemKind = "card"
	KindNote    ItemKind = "note"
)

type storedItem struct {
	ID         string   `json:"id"`
	Kind       ItemKind `json:"kind"`
	Label      string   `json:"label"`
	Tags       []string `json:"tags,omitempty"`
	AIReadable bool     `json:"aiReadable,omitempty"`

	// Login fields (password & totpSecret are sealed with AES-256-GCM + HKDF-SHA3-512)
	Site             string `json:"site,omitempty"`
	Username         string `json:"username,omitempty"`
	SealedPassword   string `json:"sealedPassword,omitempty"`
	SealedTOTPSecret string `json:"sealedTotpSecret,omitempty"`

	// Profile fields (sensitiveId sealed; maskedId safe for display)
	FullName          string `json:"fullName,omitempty"`
	Email             string `json:"email,omitempty"`
	Phone             string `json:"phone,omitempty"`
	Address           string `json:"address,omitempty"`
	City              string `json:"city,omitempty"`
	PostalCode        string `json:"postalCode,omitempty"`
	Country           string `json:"country,omitempty"`
	MaskedID          string `json:"maskedId,omitempty"`
	SealedSensitiveID string `json:"sealedSensitiveId,omitempty"`

	// Card fields (number & cvc sealed; only brand + last4 stored in metadata)
	Holder       string `json:"holder,omitempty"`
	Brand        string `json:"brand,omitempty"`
	Last4        string `json:"last4,omitempty"`
	ExpMonth     string `json:"expMonth,omitempty"`
	ExpYear      string `json:"expYear,omitempty"`
	BillingZip   string `json:"billingZip,omitempty"`
	SealedNumber string `json:"sealedNumber,omitempty"`
	SealedCVC    string `json:"sealedCvc,omitempty"`
	// AllowedSites lists the hosts Nyx may fill this card into without the owner driving the fill.
	AllowedSites []string `json:"allowedSites,omitempty"`

	// Note fields (body sealed)
	SealedNoteBody string `json:"sealedNoteBody,omitempty"`

	UpdatedAt int64 `json:"updatedAt"`
}

// ItemView is the sanitized metadata projection — NEVER contains passwords, full card numbers, CVCs, TOTP seeds, or note bodies.
type ItemView struct {
	ID             string   `json:"id"`
	Kind           ItemKind `json:"kind"`
	Label          string   `json:"label"`
	Tags           []string `json:"tags,omitempty"`
	AIReadable     bool     `json:"aiReadable,omitempty"`
	Site           string   `json:"site,omitempty"`
	Username       string   `json:"username,omitempty"`
	HasPassword    bool     `json:"hasPassword,omitempty"`
	HasTOTP        bool     `json:"hasTotp,omitempty"`
	FullName       string   `json:"fullName,omitempty"`
	Email          string   `json:"email,omitempty"`
	Phone          string   `json:"phone,omitempty"`
	Address        string   `json:"address,omitempty"`
	City           string   `json:"city,omitempty"`
	PostalCode     string   `json:"postalCode,omitempty"`
	Country        string   `json:"country,omitempty"`
	MaskedID       string   `json:"maskedId,omitempty"`
	HasSensitiveID bool     `json:"hasSensitiveId,omitempty"`
	Holder         string   `json:"holder,omitempty"`
	Brand          string   `json:"brand,omitempty"`
	Last4          string   `json:"last4,omitempty"`
	ExpMonth       string   `json:"expMonth,omitempty"`
	ExpYear        string   `json:"expYear,omitempty"`
	BillingZip     string   `json:"billingZip,omitempty"`
	HasCVC         bool     `json:"hasCvc,omitempty"`
	HasNumber      bool     `json:"hasNumber,omitempty"`
	AllowedSites   []string `json:"allowedSites,omitempty"`
	UpdatedAt      int64    `json:"updatedAt"`
}

type SaveRequest struct {
	ID          string   `json:"id,omitempty"`
	Kind        ItemKind `json:"kind"`
	Label       string   `json:"label"`
	Tags        []string `json:"tags,omitempty"`
	AIReadable  bool     `json:"aiReadable,omitempty"`
	Site        string   `json:"site,omitempty"`
	Username    string   `json:"username,omitempty"`
	Password    string   `json:"password,omitempty"`
	TOTPSecret  string   `json:"totpSecret,omitempty"`
	FullName    string   `json:"fullName,omitempty"`
	Email       string   `json:"email,omitempty"`
	Phone       string   `json:"phone,omitempty"`
	Address     string   `json:"address,omitempty"`
	City        string   `json:"city,omitempty"`
	PostalCode  string   `json:"postalCode,omitempty"`
	Country     string   `json:"country,omitempty"`
	SensitiveID string   `json:"sensitiveId,omitempty"`
	Holder      string   `json:"holder,omitempty"`
	Number      string   `json:"number,omitempty"`
	ExpMonth    string   `json:"expMonth,omitempty"`
	ExpYear     string   `json:"expYear,omitempty"`
	CVC         string   `json:"cvc,omitempty"`
	BillingZip  string   `json:"billingZip,omitempty"`
	NoteBody    string   `json:"noteBody,omitempty"`
	// AllowedSites: absent keeps the stored list, an empty list clears it.
	AllowedSites []string `json:"allowedSites"`
}

type Safe struct {
	mu    sync.RWMutex
	store *store.Store
	vault *pqcrypto.Vault
	items map[string]storedItem
}

func New(st *store.Store, vault *pqcrypto.Vault) (*Safe, error) {
	s := &Safe{
		store: st,
		vault: vault,
		items: make(map[string]storedItem),
	}
	if err := s.Reload(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Safe) Reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items = make(map[string]storedItem)
	if s.store == nil {
		return nil
	}
	var list []storedItem
	if _, err := s.store.LoadJSON(safeStateFile, &list); err != nil {
		return err
	}
	for _, it := range list {
		s.items[it.ID] = it
	}
	return nil
}

func (s *Safe) saveLocked() error {
	if s.store == nil {
		return nil
	}
	list := make([]storedItem, 0, len(s.items))
	for _, it := range s.items {
		list = append(list, it)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].UpdatedAt > list[j].UpdatedAt })
	return s.store.SaveJSON(safeStateFile, list)
}

func (s *Safe) sealField(itemID, field, plain string) (string, error) {
	sealed, err := s.vault.SealBytes("safe:"+itemID+":"+field, []byte(plain))
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(sealed), nil
}

func (s *Safe) unsealField(itemID, field, sealedB64 string) (string, error) {
	if sealedB64 == "" {
		return "", errors.New("safe: secret field empty")
	}
	raw, err := base64.StdEncoding.DecodeString(sealedB64)
	if err != nil {
		return "", err
	}
	plain, err := s.vault.UnsealBytes("safe:"+itemID+":"+field, raw)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func (s *Safe) Save(req SaveRequest) (ItemView, error) {
	label := strings.TrimSpace(req.Label)
	if label == "" {
		return ItemView{}, errors.New("safe: label is required")
	}
	switch req.Kind {
	case KindLogin, KindProfile, KindCard, KindNote:
	default:
		return ItemView{}, errors.New("safe: invalid item kind")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	id := strings.TrimSpace(req.ID)
	var cur storedItem
	if id != "" {
		if existing, ok := s.items[id]; ok {
			cur = existing
		} else {
			return ItemView{}, errors.New("safe: item not found")
		}
	} else {
		rnd, _ := pqcrypto.RandomHex(6)
		id = "safe_" + rnd
		cur = storedItem{ID: id, Kind: req.Kind}
	}

	cur.Kind = req.Kind
	cur.Label = label
	cur.Tags = cleanTags(req.Tags)
	cur.AIReadable = req.Kind == KindNote && req.AIReadable
	cur.UpdatedAt = time.Now().UnixMilli()

	switch req.Kind {
	case KindLogin:
		cur.Site = strings.TrimSpace(req.Site)
		cur.Username = strings.TrimSpace(req.Username)
		if cur.Site == "" {
			return ItemView{}, errors.New("safe: login site is required")
		}
		if req.Password != "" {
			sealed, err := s.sealField(id, "password", req.Password)
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedPassword = sealed
		}
		if strings.TrimSpace(req.TOTPSecret) != "" {
			params, err := auth.ParseSiteTOTP(req.TOTPSecret)
			if err != nil {
				return ItemView{}, fmt.Errorf("safe: invalid authenticator secret: %w", err)
			}
			sealed, err := s.sealField(id, "totp", params.Canonical())
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedTOTPSecret = sealed
		}

	case KindProfile:
		cur.FullName = strings.TrimSpace(req.FullName)
		cur.Email = strings.TrimSpace(req.Email)
		cur.Phone = strings.TrimSpace(req.Phone)
		cur.Address = strings.TrimSpace(req.Address)
		cur.City = strings.TrimSpace(req.City)
		cur.PostalCode = strings.TrimSpace(req.PostalCode)
		cur.Country = strings.TrimSpace(req.Country)
		if strings.TrimSpace(req.SensitiveID) != "" {
			clean := strings.TrimSpace(req.SensitiveID)
			sealed, err := s.sealField(id, "sensitiveId", clean)
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedSensitiveID = sealed
			cur.MaskedID = maskTail(clean)
		}

	case KindCard:
		cur.Holder = strings.TrimSpace(req.Holder)
		cur.ExpMonth = strings.TrimSpace(req.ExpMonth)
		cur.ExpYear = strings.TrimSpace(req.ExpYear)
		cur.BillingZip = strings.TrimSpace(req.BillingZip)
		if digits := onlyDigits(req.Number); digits != "" {
			if len(digits) < 12 || len(digits) > 19 {
				return ItemView{}, errors.New("safe: invalid card number length")
			}
			sealed, err := s.sealField(id, "number", digits)
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedNumber = sealed
			cur.Last4 = digits[len(digits)-4:]
			cur.Brand = detectBrand(digits)
		}
		if req.AllowedSites != nil {
			sites, err := normalizeSites(req.AllowedSites)
			if err != nil {
				return ItemView{}, err
			}
			cur.AllowedSites = sites
		}
		if cvc := onlyDigits(req.CVC); cvc != "" {
			if len(cvc) < 3 || len(cvc) > 4 {
				return ItemView{}, errors.New("safe: invalid CVC length")
			}
			sealed, err := s.sealField(id, "cvc", cvc)
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedCVC = sealed
		}

	case KindNote:
		if req.NoteBody != "" || cur.SealedNoteBody == "" {
			sealed, err := s.sealField(id, "noteBody", req.NoteBody)
			if err != nil {
				return ItemView{}, err
			}
			cur.SealedNoteBody = sealed
		}
	}

	prev, existed := s.items[id]
	s.items[id] = cur
	if err := s.saveLocked(); err != nil {
		if existed {
			s.items[id] = prev
		} else {
			delete(s.items, id)
		}
		return ItemView{}, fmt.Errorf("%w: %v", ErrPersist, err)
	}
	if s.store != nil {
		_, _ = s.store.AppendAudit("owner", "safe.save", id, "allowed", string(cur.Kind)+":"+cur.Label)
	}
	return toView(cur), nil
}

// Delete removes an item. It reports (false, nil) for an unknown id; if the change cannot be written
// to disk the item stays and an error wrapping ErrPersist is returned.
func (s *Safe) Delete(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, ok := s.items[id]
	if !ok {
		return false, nil
	}
	delete(s.items, id)
	if err := s.saveLocked(); err != nil {
		s.items[id] = prev
		return false, fmt.Errorf("%w: %v", ErrPersist, err)
	}
	if s.store != nil {
		_, _ = s.store.AppendAudit("owner", "safe.delete", id, "allowed", "deleted safe item")
	}
	return true, nil
}

func (s *Safe) ListOwner() []ItemView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ItemView, 0, len(s.items))
	for _, it := range s.items {
		out = append(out, toView(it))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out
}

// ListForAI returns sanitized metadata for blind-fill & AI-authorized notes ONLY (hides owner-private notes).
func (s *Safe) ListForAI() []ItemView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]ItemView, 0, len(s.items))
	for _, it := range s.items {
		if it.Kind == KindNote && !it.AIReadable {
			continue
		}
		v := toView(it)
		if it.Kind == KindCard {
			// The model picks a card by label, brand and last four digits; the rest is filled, never told.
			v.Holder, v.ExpMonth, v.ExpYear, v.BillingZip = "", "", "", ""
		}
		out = append(out, v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out
}

func (s *Safe) ReadOwnerNote(id string) (string, error) {
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok || it.Kind != KindNote {
		return "", errors.New("safe: note not found")
	}
	return s.unsealField(id, "noteBody", it.SealedNoteBody)
}

// ReadNoteForAI enforces the per-note AIReadable toggle fail-closed.
func (s *Safe) ReadNoteForAI(id string) (string, error) {
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok || it.Kind != KindNote {
		return "", errors.New("safe: note not found")
	}
	if !it.AIReadable {
		return "", errors.New("safe: access denied — note is marked owner-private")
	}
	return s.unsealField(id, "noteBody", it.SealedNoteBody)
}

// GenerateOwnerTOTP computes the live RFC 6238 code for a stored website login and how long it stays valid.
func (s *Safe) GenerateOwnerTOTP(id string, now time.Time) (string, int, error) {
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok || it.Kind != KindLogin || it.SealedTOTPSecret == "" {
		return "", 0, errors.New("safe: login TOTP secret not configured")
	}
	sec, err := s.unsealField(id, "totp", it.SealedTOTPSecret)
	if err != nil {
		return "", 0, err
	}
	params, err := auth.ParseSiteTOTP(sec)
	if err != nil {
		return "", 0, err
	}
	return params.Code(now)
}

// ResolveLoginSecret unseals login credentials strictly inside Go memory for blind-fill engines (never exposed to LLM).
func (s *Safe) ResolveLoginSecret(id string) (username, password, totpCode string, err error) {
	s.mu.RLock()
	it, ok := s.items[id]
	s.mu.RUnlock()
	if !ok || it.Kind != KindLogin {
		return "", "", "", errors.New("safe: login not found")
	}
	if it.SealedPassword != "" {
		if password, err = s.unsealField(id, "password", it.SealedPassword); err != nil {
			return "", "", "", err
		}
		s.registerSensitive(password)
	}
	if it.SealedTOTPSecret != "" {
		totpCode, _, _ = s.GenerateOwnerTOTP(id, time.Now()) // an unusable seed must not block the password
	}
	return it.Username, password, totpCode, nil
}

func toView(it storedItem) ItemView {
	return ItemView{
		ID:             it.ID,
		Kind:           it.Kind,
		Label:          it.Label,
		Tags:           append([]string(nil), it.Tags...),
		AIReadable:     it.AIReadable,
		Site:           it.Site,
		Username:       it.Username,
		HasPassword:    it.SealedPassword != "",
		HasTOTP:        it.SealedTOTPSecret != "",
		FullName:       it.FullName,
		Email:          it.Email,
		Phone:          it.Phone,
		Address:        it.Address,
		City:           it.City,
		PostalCode:     it.PostalCode,
		Country:        it.Country,
		MaskedID:       it.MaskedID,
		HasSensitiveID: it.SealedSensitiveID != "",
		Holder:         it.Holder,
		Brand:          it.Brand,
		Last4:          it.Last4,
		ExpMonth:       it.ExpMonth,
		ExpYear:        it.ExpYear,
		BillingZip:     it.BillingZip,
		HasCVC:         it.SealedCVC != "",
		HasNumber:      it.SealedNumber != "",
		AllowedSites:   append([]string(nil), it.AllowedSites...),
		UpdatedAt:      it.UpdatedAt,
	}
}

func cleanTags(tags []string) []string {
	var out []string
	for _, t := range tags {
		if s := strings.TrimSpace(t); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func onlyDigits(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func maskTail(s string) string {
	if len(s) <= 4 {
		return "••••"
	}
	return "•••• " + s[len(s)-4:]
}

func detectBrand(digits string) string {
	switch {
	case strings.HasPrefix(digits, "4"):
		return "Visa"
	case strings.HasPrefix(digits, "5"), strings.HasPrefix(digits, "2"):
		return "Mastercard"
	case strings.HasPrefix(digits, "34"), strings.HasPrefix(digits, "37"):
		return "Amex"
	case strings.HasPrefix(digits, "62"):
		return "UnionPay"
	default:
		return "Card"
	}
}
