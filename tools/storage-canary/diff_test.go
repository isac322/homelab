package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestDiffRetainsBoundedEvidence(t *testing.T) {
	// A long changed extent and many short changes exercise both memory bounds.
	const chunk = 1 << 20
	source, local := make([]byte, 2*chunk), make([]byte, 2*chunk)
	start := chunk - 8
	for i := start; i < chunk+130; i++ {
		local[i] = 0xff
	}
	const shortRanges = 4096
	for i := range shortRanges {
		local[chunk+160+32*i] = 1
	}

	summary, err := diff(bytes.NewReader(source), bytes.NewReader(local))
	if !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	if summary.count != 1+shortRanges || len(summary.samples) != maxReportedRanges {
		t.Fatalf("got %d total ranges and %d samples", summary.count, len(summary.samples))
	}
	first := summary.samples[0]
	if first.Offset != int64(start) || first.Len != 138 || first.Source != strings.Repeat("00", maxRangePreviewBytes) || first.Local != strings.Repeat("ff", maxRangePreviewBytes) {
		t.Fatalf("wrong preview for extent crossing a read boundary: %+v", first)
	}
	last := summary.samples[len(summary.samples)-1]
	if last.Offset != chunk+160+32*(maxReportedRanges-2) || last.Len != 1 || last.Source != "00" || last.Local != "01" {
		t.Fatalf("wrong last retained range: %+v", last)
	}
	encoded, err := json.MarshalIndent(summary.samples, "", "  ")
	if err != nil || len(encoded) > 64<<10 {
		t.Fatalf("evidence array is %d bytes, error: %v", len(encoded), err)
	}
}

func TestDiffPreservesShortRangesAndEqualBytes(t *testing.T) {
	const chunk = 1 << 20
	source, local := make([]byte, chunk+64), make([]byte, chunk+64)
	summary, err := diff(bytes.NewReader(source), bytes.NewReader(local))
	if !errors.Is(err, io.EOF) || summary.count != 0 || len(summary.samples) != 0 {
		t.Fatalf("equal inputs: %+v, %v", summary, err)
	}

	// Group changes separated by 16 equal bytes across an input boundary,
	// and start a new range when the gap is 17 bytes.
	local[chunk-2], local[chunk+15], local[chunk+33] = 1, 2, 3
	summary, err = diff(bytes.NewReader(source), bytes.NewReader(local))
	if !errors.Is(err, io.EOF) || summary.count != 2 || len(summary.samples) != 2 {
		t.Fatalf("short differences: %+v, %v", summary, err)
	}
	want := [2]diffRange{
		{Offset: chunk - 2, Len: 18, Source: strings.Repeat("00", 18), Local: "01" + strings.Repeat("00", 16) + "02"},
		{Offset: chunk + 33, Len: 1, Source: "00", Local: "03"},
	}
	for i, expected := range want {
		if got := summary.samples[i]; got != expected {
			t.Errorf("range %d: got %+v, want %+v", i, got, expected)
		}
	}
}
