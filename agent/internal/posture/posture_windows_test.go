//go:build windows

package posture

import "testing"

func TestParsePSBool(t *testing.T) {
	cases := map[string]*bool{
		"True":                                boolPtr(true),
		"true\r\n":                            boolPtr(true),
		"False":                               boolPtr(false),
		" FALSE ":                             boolPtr(false),
		"":                                    nil, // Defender in passive mode prints nothing
		"Get-BitLockerVolume : Access denied": nil,
		"True\r\nTrue":                        nil, // more than one line is not an answer
	}
	for in, want := range cases {
		got := parsePSBool(in)
		switch {
		case want == nil && got != nil:
			t.Errorf("parsePSBool(%q) = %v, want unknown", in, *got)
		case want != nil && (got == nil || *got != *want):
			t.Errorf("parsePSBool(%q) = %v, want %v", in, got, *want)
		}
	}
}
