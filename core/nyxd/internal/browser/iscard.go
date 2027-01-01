package browser

import "nyx.sovereign/core/nyxd/internal/safe"

// IsCard reports whether a Safe item is a payment card, which has its own approval for every fill.
func (m *Manager) IsCard(safeItemID string) bool {
	it, err := m.safeItem(safeItemID)
	return err == nil && it.Kind == safe.KindCard
}
