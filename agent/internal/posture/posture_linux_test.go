//go:build linux

package posture

import "testing"

func TestHasCryptDevice(t *testing.T) {
	if !hasCryptDevice("disk\npart\ncrypt\nlvm\n") {
		t.Error("a crypt mapping was not detected")
	}
	if hasCryptDevice("disk\npart\nlvm\nrom\n") {
		t.Error("no crypt mapping, but one was reported")
	}
	// The match is the TYPE column exactly — not any line containing the word.
	if hasCryptDevice("disk\ncryptsetup-not-a-type\n") {
		t.Error("a substring match was treated as a crypt device")
	}
	if hasCryptDevice("") {
		t.Error("empty output reported encryption")
	}
}
