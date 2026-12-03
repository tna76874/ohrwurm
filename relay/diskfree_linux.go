package main

import "syscall"

// diskSpace liefert freien (für Nicht-root nutzbaren) und gesamten Platz des
// Dateisystems, auf dem dir liegt. -1, wenn unbekannt.
func diskSpace(dir string) (free, total int64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return -1, -1
	}
	return int64(st.Bavail) * int64(st.Bsize), int64(st.Blocks) * int64(st.Bsize)
}
