package browser

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// refreshTabsOp re-reads the tab list from the browser, keeping the last known one on failure.
func (m *Manager) refreshTabsOp(ctx context.Context) []TabInfo {
	var tabs []TabInfo
	if m.debugPort == 0 {
		if m.cdp != nil {
			m.mu.Lock()
			tabs = []TabInfo{{ID: m.activeTabID, Title: m.state.Title, URL: m.state.URL, Active: true}}
			m.mu.Unlock()
		}
	} else {
		targets, err := devtoolsList(ctx, m.debugPort)
		if err != nil {
			m.mu.Lock()
			defer m.mu.Unlock()
			return m.state.Tabs
		}
		scrub := m.knownScrubber(nil)
		tabs = make([]TabInfo, 0, len(targets))
		for _, t := range targets {
			if t.Type == "page" {
				tabs = append(tabs, TabInfo{ID: t.ID, Title: scrub.text(t.Title), URL: scrub.text(t.URL), Active: t.ID == m.activeTabID})
			}
		}
	}
	m.mu.Lock()
	m.state.Tabs = tabs
	m.mu.Unlock()
	return tabs
}

func (m *Manager) ListTabs(ctx context.Context) ([]TabInfo, error) {
	st, err := m.aiOp(ctx, m.listTabsOp)
	return st.Tabs, err
}

func (m *Manager) OwnerListTabs(ctx context.Context) ([]TabInfo, error) {
	st, err := m.ownerOp(ctx, m.listTabsOp)
	return st.Tabs, err
}

func (m *Manager) listTabsOp(ctx context.Context) error {
	if m.cdp != nil {
		m.refreshTabsOp(ctx)
	}
	return nil
}

func (m *Manager) NewTab(ctx context.Context, sessionID, rawURL string) (State, error) {
	target, err := m.tabURL(ctx, rawURL)
	if err != nil {
		return m.Status(), err
	}
	return m.aiOp(ctx, func(ctx context.Context) error { return m.newTabOp(ctx, sessionID, target) })
}

func (m *Manager) OwnerNewTab(ctx context.Context, rawURL string) (State, error) {
	target, err := m.tabURL(ctx, rawURL)
	if err != nil {
		return m.OwnerStatus(), err
	}
	return m.ownerOp(ctx, func(ctx context.Context) error { return m.newTabOp(ctx, "", target) })
}

func (m *Manager) tabURL(ctx context.Context, rawURL string) (string, error) {
	if strings.TrimSpace(rawURL) == "" {
		return "", nil
	}
	u, err := m.ValidateURL(ctx, rawURL)
	if err != nil {
		return "", err
	}
	return u.String(), nil
}

func (m *Manager) newTabOp(ctx context.Context, taintSession, target string) error {
	if err := m.ensureRunningOp(ctx); err != nil {
		return err
	}
	if m.debugPort != 0 {
		// Open blank and attach before navigating, so proxy authentication, downloads and dialogs are
		// under control from the first request on.
		var created devtoolsTarget
		if err := devtoolsGet(ctx, http.MethodPut, m.debugPort, "new?"+url.QueryEscape("about:blank"), &created); err != nil || created.WSURL == "" {
			return errors.New("browser: failed to open new tab")
		}
		c, err := dialCDP(ctx, created.WSURL)
		if err != nil {
			return err
		}
		m.attachOp(ctx, c, created.ID)
	}
	if target != "" {
		m.taint(taintSession)
		if err := m.gotoOp(ctx, target); err != nil {
			return err
		}
	}
	return m.snapshotOp(ctx)
}

func (m *Manager) SwitchTab(ctx context.Context, tabID string) (State, error) {
	return m.aiOp(ctx, func(ctx context.Context) error { return m.switchTabOp(ctx, tabID) })
}

func (m *Manager) OwnerSwitchTab(ctx context.Context, tabID string) (State, error) {
	return m.ownerOp(ctx, func(ctx context.Context) error { return m.switchTabOp(ctx, tabID) })
}

func (m *Manager) switchTabOp(ctx context.Context, tabID string) error {
	tabID = strings.TrimSpace(tabID)
	if tabID == "" {
		return errors.New("browser: tabId is required")
	}
	if m.debugPort == 0 {
		return errors.New("browser: multi-tab unavailable in mock/stopped state")
	}
	if err := m.attachTabOp(ctx, tabID); err != nil {
		return err
	}
	_ = devtoolsGet(ctx, http.MethodGet, m.debugPort, "activate/"+url.PathEscape(tabID), nil)
	return m.snapshotOp(ctx)
}

func (m *Manager) attachTabOp(ctx context.Context, tabID string) error {
	targets, err := devtoolsList(ctx, m.debugPort)
	if err != nil {
		return err
	}
	for _, t := range targets {
		if t.ID == tabID && t.Type == "page" && t.WSURL != "" {
			c, err := dialCDP(ctx, t.WSURL)
			if err != nil {
				return err
			}
			m.attachOp(ctx, c, tabID)
			return nil
		}
	}
	return errors.New("browser: tab not found")
}

func (m *Manager) CloseTab(ctx context.Context, tabID string) (State, error) {
	return m.aiOp(ctx, func(ctx context.Context) error { return m.closeTabOp(ctx, tabID) })
}

func (m *Manager) OwnerCloseTab(ctx context.Context, tabID string) (State, error) {
	return m.ownerOp(ctx, func(ctx context.Context) error { return m.closeTabOp(ctx, tabID) })
}

func (m *Manager) closeTabOp(ctx context.Context, tabID string) error {
	if m.debugPort == 0 {
		return errors.New("browser: not running")
	}
	if tabID = strings.TrimSpace(tabID); tabID == "" {
		tabID = m.activeTabID
	}
	_ = devtoolsGet(ctx, http.MethodGet, m.debugPort, "close/"+url.PathEscape(tabID), nil)
	if err := sleepCtx(ctx, 150*time.Millisecond); err != nil {
		return err
	}
	tabs := m.refreshTabsOp(ctx)
	if len(tabs) == 0 {
		m.stopOp()
		m.emitState()
		return nil
	}
	if tabID == m.activeTabID {
		if err := m.attachTabOp(ctx, tabs[0].ID); err != nil {
			return err
		}
	}
	return m.snapshotOp(ctx)
}
