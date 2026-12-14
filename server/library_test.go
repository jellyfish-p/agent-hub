package main

import (
	"strings"
	"testing"
)

func TestLibrary(t *testing.T) {
	dir := t.TempDir()
	open := func() *library {
		l, err := openLibrary(dir)
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	l := open()
	defer func() { l.root.Close() }()
	id := strings.Repeat("b", 32)
	request := func(actor, op string, args libraryArgs, wantOK bool) any {
		t.Helper()
		out, err := l.request(actor, "library."+op, args)
		if (err == nil) != wantOK {
			t.Fatalf("%s %s = %v, %v", actor, op, out, err)
		}
		return out
	}
	zero := 0
	upload := libraryArgs{ID: id, Count: 1, Data: "encrypted manifest"}
	chunk := libraryArgs{ID: id, Index: &zero, Data: "encrypted data"}
	request("web", "begin", libraryArgs{ID: "../x", Count: 1}, false)
	request("web", "begin", libraryArgs{ID: id, Count: maxChunks + 1}, false)
	request("web", "begin", upload, true)
	request("web", "begin", upload, false)
	request("web", "finish", upload, false)
	request("web", "put", libraryArgs{ID: id, Data: "missing index"}, false)
	request("mac-a", "put", chunk, false)
	request("web", "put", chunk, true)
	request("web", "put", chunk, false)
	request("mac-a", "get", chunk, false)
	if len(request("web", "list", libraryArgs{}, true).([]manifest)) != 0 {
		t.Fatal("partial upload visible")
	}
	l.root.Close()
	l = open()
	if l.used != int64(len(chunk.Data)) {
		t.Fatalf("wrong pending quota %d", l.used)
	}
	request("mac-a", "finish", upload, false)
	request("web", "finish", upload, true)
	l.root.Close()
	l = open()
	files := request("mac-a", "list", libraryArgs{}, true).([]manifest)
	if len(files) != 1 || files[0].Owner != "web" || files[0].Data != upload.Data {
		t.Fatal(files)
	}
	if request("mac-a", "get", chunk, true).(map[string]string)["data"] != chunk.Data {
		t.Fatal("changed ciphertext")
	}
	request("mac-a", "delete", upload, false)
	request("web", "delete", upload, true)
	if l.used != 0 {
		t.Fatalf("wrong quota after deletion %d", l.used)
	}
	request("web", "begin", upload, true)
	l.used = quota
	request("web", "put", chunk, false)
}
