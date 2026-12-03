package main

import (
	"encoding/hex"
	"fmt"
	"io"
)

const (
	maxReportedRanges    = 128
	maxRangePreviewBytes = 64
)

type diffRange struct {
	Offset int64  `json:"offset"`
	Len    int    `json:"len"`
	Source string `json:"source"`
	Local  string `json:"local"`
}

type diffSummary struct {
	count   int
	samples []diffRange
}

// diff counts all changed ranges, but retains only a bounded sample. Changes
// separated by at most 16 equal bytes belong to the same range.
func diff(a, b io.Reader) (diffSummary, error) {
	ba, bb := make([]byte, 1<<20), make([]byte, 1<<20)
	var summary diffSummary
	var current diffRange
	var src, local [maxRangePreviewBytes]byte
	var off int64

	finish := func() {
		if summary.count == 0 || summary.count > maxReportedRanges {
			return
		}
		n := min(current.Len, maxRangePreviewBytes)
		current.Source = hex.EncodeToString(src[:n])
		current.Local = hex.EncodeToString(local[:n])
		summary.samples = append(summary.samples, current)
	}
	for {
		na, ea := io.ReadFull(a, ba)
		nb, eb := io.ReadFull(b, bb)
		n := min(na, nb)
		capture := func() {
			if summary.count == 0 || summary.count > maxReportedRanges {
				return
			}
			// Include matching bytes after the last change: the next buffer
			// may extend this range. finish trims the preview to its length.
			start := max(current.Offset, off)
			end := min(current.Offset+maxRangePreviewBytes, off+int64(n))
			if start < end {
				copy(src[start-current.Offset:], ba[start-off:end-off])
				copy(local[start-current.Offset:], bb[start-off:end-off])
			}
		}
		for i := range n {
			if ba[i] == bb[i] {
				continue
			}
			pos := off + int64(i)
			if summary.count != 0 && pos <= current.Offset+int64(current.Len)+16 {
				current.Len = int(pos - current.Offset + 1)
				continue
			}
			capture()
			finish()
			summary.count++
			current = diffRange{Offset: pos, Len: 1}
		}
		capture()
		off += int64(n)
		if ea != nil || eb != nil || na != nb {
			finish()
			if na != nb {
				return summary, fmt.Errorf("length differs at %d", off)
			}
			return summary, io.EOF
		}
	}
}
