package main

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Display metadata is keyed by the immutable routing ID. Neither value takes
// part in authentication or becomes a path in the library.
type deviceLabel struct {
	Alias string `json:"alias"`
	OS    string `json:"os"`
}

type availability struct {
	Name   string `json:"name"`
	Online bool   `json:"online"`
	deviceLabel
}

const labelsFile = "devices.json"

func validLabel(raw string, maxChars int) bool {
	for _, r := range raw {
		if !unicode.IsPrint(r) || r == utf8.RuneError {
			return false
		}
	}
	value := strings.TrimSpace(raw)
	return (raw == "" || value != "") && utf8.RuneCountInString(value) <= maxChars
}

func (l *library) loadLabels() error {
	l.labels = make(map[string]deviceLabel)
	// An interrupted atomic write never supersedes the last committed version.
	if err := l.root.Remove(labelsFile + ".tmp"); err != nil && !os.IsNotExist(err) {
		return err
	}
	info, err := l.root.Lstat(labelsFile)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > wireSize {
		return errors.New("invalid device metadata file")
	}
	data, err := l.root.ReadFile(labelsFile)
	if err != nil {
		return err
	}
	if json.Unmarshal(data, &l.labels) != nil || l.labels == nil {
		return errors.New("invalid device metadata")
	}
	for name, label := range l.labels {
		if !deviceName.MatchString(name) || !validLabel(label.OS, 48) || !validLabel(label.Alias, 40) {
			return errors.New("invalid device label")
		}
	}
	return nil
}

// Caller holds deviceMu. Publish only after the atomic rename succeeds.
func (l *library) saveLabel(name string, label deviceLabel) error {
	if l.labels[name] == label {
		return nil
	}
	next := maps.Clone(l.labels)
	next[name] = label
	data, err := json.Marshal(next)
	if err != nil || len(data) > wireSize || l.store(labelsFile, data) != nil {
		return unavailable
	}
	l.labels = next
	return nil
}

func (h *hub) register(s *session, system string) error {
	// Serialize host registration with label changes. A rejected duplicate
	// must not replace the OS of the active host. No disk I/O under h.mu.
	l := h.library
	l.deviceMu.Lock()
	defer l.deviceMu.Unlock()
	h.mu.Lock()
	duplicate := h.hosts[s.name] != nil
	h.mu.Unlock()
	if duplicate {
		return errors.New("Duplicate device")
	}
	if system != "" {
		label := l.labels[s.name]
		label.OS = system
		if err := l.saveLabel(s.name, label); err != nil {
			return err
		}
	}
	h.mu.Lock()
	h.hosts[s.name] = s
	h.mu.Unlock()
	return nil
}

func (h *hub) rename(actor, name string, alias *string) error {
	if h.devices[actor].Kind != "remote" || h.devices[name].Kind != "computer" {
		return unavailable
	}
	if alias == nil || !validLabel(*alias, 40) {
		return errors.New("Invalid device alias")
	}
	l := h.library
	l.deviceMu.Lock()
	defer l.deviceMu.Unlock()
	label := l.labels[name]
	label.Alias = strings.TrimSpace(*alias)
	return l.saveLabel(name, label)
}

func (h *hub) devicesList() []availability {
	list := make([]availability, 0, len(h.devices))
	l := h.library
	l.deviceMu.Lock()
	h.mu.Lock()
	for name, d := range h.devices {
		if d.Kind == "computer" {
			list = append(list, availability{Name: name, Online: h.hosts[name] != nil, deviceLabel: l.labels[name]})
		}
	}
	h.mu.Unlock()
	l.deviceMu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return list
}
