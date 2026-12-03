package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestListModelsSplitsAsrAndLlm(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, body string) {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("onnx-community/whisper-base/config.json", `{"model_type":"whisper"}`)
	write("onnx-community/Qwen2.5-0.5B-Instruct/config.json", `{"model_type":"qwen2"}`)
	write("onnx-community/broken/README.md", `kein config.json`)
	asr, llm := listModels(dir)
	if !reflect.DeepEqual(asr, []string{"onnx-community/whisper-base"}) {
		t.Fatalf("asr = %v", asr)
	}
	if !reflect.DeepEqual(llm, []string{"onnx-community/Qwen2.5-0.5B-Instruct"}) {
		t.Fatalf("llm = %v", llm)
	}
}
