//go:build !linux

package main

// diskSpace ist nur unter Linux implementiert; anderswo gilt nur OHRWURM_HF_CACHE_MAX.
func diskSpace(string) (free, total int64) { return -1, -1 }
