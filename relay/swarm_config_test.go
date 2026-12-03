package main

import "testing"

// Schwarm-KI ist standardmäßig aus: dann auch kein Modell-Proxy (/hf/) und keine
// Hugging-Face-Freigabe in der CSP.
func TestSwarmOffByDefault(t *testing.T) {
	t.Setenv("OHRWURM_AUTH", "dev")
	c, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if c.Swarm || len(c.LLMSources) != 0 {
		t.Fatalf("Schwarm-KI sollte aus sein: swarm=%v quellen=%v", c.Swarm, c.LLMSources)
	}
	t.Setenv("OHRWURM_SWARM", "on")
	if c, err = loadConfig(); err != nil || !c.Swarm || !has(c.LLMSources, "relay") {
		t.Fatalf("OHRWURM_SWARM=on: swarm=%v quellen=%v err=%v", c.Swarm, c.LLMSources, err)
	}
	t.Setenv("OHRWURM_SWARM", "vielleicht")
	if _, err = loadConfig(); err == nil {
		t.Fatal("ungültiger Wert akzeptiert")
	}
}
