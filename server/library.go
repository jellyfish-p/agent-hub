package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"sort"
	"strconv"
	"sync"
	"time"
)

const (
	maxItems  = 512
	maxChunks = (64<<20 + (384 << 10) - 1) / (384 << 10)
	quota     = 2 << 30
)

var unavailable = errors.New("Operation unavailable")

type libraryArgs struct {
	ID    string `json:"id"`
	Count int    `json:"count"`
	Index *int   `json:"index"`
	Data  string `json:"data"`
}

// The relay stores only routing metadata and ciphertext, including encrypted names.
type manifest struct {
	ID    string `json:"id"`
	Owner string `json:"owner"`
	Count int    `json:"count"`
	Data  string `json:"data"`
}

type item struct {
	manifest
	size      int64
	published time.Time // Zero until the final atomic rename.
}

type library struct {
	logins loginStore
	mu     sync.Mutex
	root   *os.Root
	items  map[string]*item
	used   int64

	deviceMu sync.Mutex // Independent of file uploads and downloads.
	labels   map[string]deviceLabel
}

func openLibrary(path string) (*library, error) {
	if err := os.MkdirAll(path, 0700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	l := &library{root: root, items: make(map[string]*item)}
	if err := l.loadLogins(); err != nil {
		root.Close()
		return nil, err
	}
	if err := l.loadLabels(); err != nil {
		root.Close()
		return nil, err
	}
	if err := l.load(); err != nil {
		root.Close()
		return nil, err
	}
	return l, nil
}

func (l *library) load() error {
	dirs, err := fs.ReadDir(l.root.FS(), ".")
	if err != nil {
		return err
	}
	for _, d := range dirs {
		id := d.Name()
		if !d.IsDir() || !validID.MatchString(id) {
			continue
		}
		entry := new(item)
		l.items[id] = entry
		files, err := fs.ReadDir(l.root.FS(), id)
		if err != nil {
			return err
		}
		for _, f := range files {
			meta, err := f.Info()
			if err != nil {
				return err
			}
			if !meta.Mode().IsRegular() {
				return errors.New("unexpected link or directory in library item " + id)
			}
			switch f.Name() {
			case "manifest", "pending":
				if meta.Size() > 4096 {
					return errors.New("invalid library record " + id)
				}
				buf, err := l.root.ReadFile(id + "/" + f.Name())
				if err != nil {
					return err
				}
				if err := json.Unmarshal(buf, &entry.manifest); err != nil || entry.ID != id ||
					entry.Count < 1 || entry.Count > maxChunks || !deviceName.MatchString(entry.Owner) {
					return errors.New("invalid library record " + id)
				}
				if f.Name() == "manifest" {
					entry.published = meta.ModTime()
				}
			default:
				// Count interrupted uploads toward the same limit after restart.
				entry.size += meta.Size()
				l.used += meta.Size()
			}
		}
	}
	return nil
}

// Publish a complete chunk at once. Calls are serialized by library.mu.
func (l *library) store(path string, data []byte) error {
	tmp := path + ".tmp"
	file, err := l.root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return unavailable
	}
	defer l.root.Remove(tmp)
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err != nil || closeErr != nil || l.root.Rename(tmp, path) != nil {
		return unavailable
	}
	return nil
}

func (l *library) list() []manifest {
	entries := make([]manifest, 0, len(l.items))
	for _, f := range l.items {
		if !f.published.IsZero() {
			entries = append(entries, f.manifest)
		}
	}
	sort.Slice(entries, func(i, j int) bool {
		return l.items[entries[i].ID].published.After(l.items[entries[j].ID].published)
	})
	return entries[:min(maxItems, len(entries))]
}

func (l *library) request(actor, op string, a libraryArgs) (any, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if op == "library.list" {
		return l.list(), nil
	}
	if !validID.MatchString(a.ID) {
		return nil, errors.New("Invalid ID")
	}
	id := a.ID
	entry := l.items[id]
	if op == "library.begin" {
		if a.Count < 1 || a.Count > maxChunks {
			return nil, errors.New("Invalid chunk count")
		}
		if len(a.Data) > 2048 || len(l.items) >= maxItems {
			return nil, errors.New("Library limit reached")
		}
		if entry != nil || l.root.Mkdir(id, 0700) != nil {
			return nil, unavailable
		}
		meta := manifest{ID: id, Owner: actor, Count: a.Count, Data: a.Data}
		buf, err := json.Marshal(meta)
		if err != nil || len(buf) > 4096 || l.store(id+"/pending", buf) != nil {
			l.root.Remove(id)
			return nil, unavailable
		}
		l.items[id] = &item{manifest: meta}
		return map[string]string{"id": id}, nil
	}

	if entry == nil || entry.Owner == "" {
		return nil, unavailable
	}
	pending := entry.published.IsZero()
	switch op {
	case "library.delete":
		if entry.Owner != actor {
			return nil, errors.New("Only the publisher can remove a shared file")
		}
		if l.root.RemoveAll(id) != nil {
			return nil, unavailable
		}
		l.used -= entry.size
		delete(l.items, id)
		return map[string]string{"removed": id}, nil
	case "library.finish":
		if entry.Owner != actor || !pending {
			return nil, errors.New("Not the uploader")
		}
		for i := 0; i < entry.Count; i++ {
			info, err := l.root.Lstat(id + "/" + strconv.Itoa(i))
			if err != nil || !info.Mode().IsRegular() {
				return nil, errors.New("Incomplete upload")
			}
		}
		if l.root.Rename(id+"/pending", id+"/manifest") != nil {
			return nil, unavailable
		}
		entry.published = time.Now()
		return entry.manifest, nil
	}

	if a.Index == nil || *a.Index < 0 || *a.Index >= entry.Count {
		return nil, errors.New("Invalid chunk index")
	}
	path := id + "/" + strconv.Itoa(*a.Index)
	if op == "library.get" {
		if pending {
			return nil, errors.New("Not ready")
		}
		if info, err := l.root.Lstat(path); err != nil || !info.Mode().IsRegular() || info.Size() >= 720000 {
			return nil, unavailable
		}
		buf, err := l.root.ReadFile(path)
		if err != nil {
			return nil, unavailable
		}
		return map[string]string{"data": string(buf)}, nil
	}
	if op != "library.put" || entry.Owner != actor || !pending {
		return nil, errors.New("Invalid library operation")
	}
	n := int64(len(a.Data))
	if _, err := l.root.Lstat(path); !os.IsNotExist(err) || n >= 720000 || l.used+n > quota {
		return nil, errors.New("Chunk exists or library quota exceeded")
	}
	if err := l.store(path, []byte(a.Data)); err != nil {
		return nil, err
	}
	entry.size += n
	l.used += n
	return map[string]int{"index": *a.Index}, nil
}
