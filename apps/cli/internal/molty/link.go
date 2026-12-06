package molty

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Link is the persisted single-device relay connection.
type Link struct {
	Relay  string `json:"relay"`
	Device string `json:"device_id"`
	Token  string `json:"agent_token"`
}

// DefaultRelay is the CLI's default agent-link relay, used by `molty pair` when
// neither --relay nor MOLTY_RELAY is set. Same value as the firmware's
// CONFIG_MOLTY_DEFAULT_RELAY and the console's DEFAULT_RELAY (docs/AGENT-LINK.md).
const DefaultRelay = "https://relay.molty.uno"

func linkPath() (string, error) {
	d, err := configDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "link.json"), nil
}
func resolveConfig(cfg Config) (Config, error) {
	// An explicit direct URL remains an escape hatch from a saved relay link.
	if cfg.Relay == "" && cfg.PrivateLink == nil && cfg.Kid == "" && (strings.HasPrefix(cfg.Device, "http://") || strings.HasPrefix(cfg.Device, "https://")) {
		return cfg, nil
	}
	relay, device, token, kid := cfg.Relay, cfg.Device, cfg.Token, cfg.Kid
	if relay == "" {
		relay = os.Getenv("MOLTY_RELAY")
	}
	if device == "" {
		device = os.Getenv("MOLTY_DEVICE")
	}
	if token == "" {
		token = os.Getenv("MOLTY_TOKEN")
	}
	if kid == "" {
		kid = os.Getenv("MOLTY_KID")
	}
	explicitRelay, explicitToken := relay, token

	// Load legacy link.json as fallback info only; never let it bypass a private pin.
	var legacyLink *Link
	if path, err := linkPath(); err == nil {
		data, rerr := os.ReadFile(path)
		if rerr != nil && !os.IsNotExist(rerr) {
			return cfg, fmt.Errorf("read relay link: %w", rerr)
		}
		if rerr == nil {
			var link Link
			if uerr := json.Unmarshal(data, &link); uerr != nil {
				return cfg, fmt.Errorf("read relay link: %w", uerr)
			}
			legacyLink = &link
		}
	} else {
		return cfg, err
	}

	// Enforce explicit PrivateLink consistency.
	if cfg.PrivateLink != nil {
		pl := *cfg.PrivateLink
		if device != "" && device != pl.DeviceID {
			return cfg, fmt.Errorf("device %q does not match private link device %q", device, pl.DeviceID)
		}
		if explicitRelay != "" && strings.TrimRight(explicitRelay, "/") != strings.TrimRight(pl.Relay, "/") {
			return cfg, fmt.Errorf("relay %q does not match private link relay %q", explicitRelay, pl.Relay)
		}
		device = pl.DeviceID
		relay = pl.Relay
		if token == "" {
			if _, tp, _, err := privateLinkPaths(pl.DeviceID, pl.Kid); err == nil {
				if tb, rerr := os.ReadFile(tp); rerr == nil {
					token = strings.TrimSpace(string(tb))
				}
			}
		}
		if token == "" {
			return cfg, fmt.Errorf("private link %s-%s is missing its agent token; refusing unsealed fallback", pl.DeviceID, pl.Kid)
		}
	} else if !cfg.SkipPin {
		// Resolve private pin independently of token selection (never silently downgrade).
		pinDevice := device
		if pinDevice == "" && explicitToken != "" && legacyLink != nil {
			pinDevice = legacyLink.Device
		}
		pl, ptok, ok, err := resolvePrivatePin(pinDevice, kid, explicitRelay, explicitToken)
		if err != nil {
			return cfg, fmt.Errorf("read private link: %w", err)
		}
		if ok {
			cfg.PrivateLink = pl
			relay = pl.Relay
			device = pl.DeviceID
			token = ptok
		}
	}

	// Fall back to legacy link.json only when no private link exists for the target.
	if cfg.PrivateLink == nil && legacyLink != nil && (relay == "" || device == "" || token == "") {
		if relay == "" {
			relay = legacyLink.Relay
		}
		if device == "" {
			device = legacyLink.Device
		}
		if token == "" {
			token = legacyLink.Token
		}
	}
	cfg.Relay, cfg.Device, cfg.Token, cfg.Kid = relay, device, token, kid
	return cfg, nil
}

// SaveLink atomically publishes credentials using a private temporary file.
func SaveLink(link Link) error {
	if link.Relay == "" || link.Device == "" || link.Token == "" {
		return fmt.Errorf("incomplete relay link")
	}
	path, err := linkPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".link-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	data, err := json.MarshalIndent(link, "", "  ")
	if err == nil {
		_, err = file.Write(append(data, '\n'))
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

// PairAndSave waits for approval and saves credentials without printing the token.
func (c *Client) PairAndSave(ctx context.Context, code, name string) (Result, error) {
	result, err := c.Pair(ctx, code, name)
	if err != nil {
		return result, err
	}
	relay, ok := c.Transport.(*RelayTransport)
	if !ok {
		return nil, fmt.Errorf("pair requires relay mode")
	}
	token, _ := result["agent_token"].(string)
	if err := SaveLink(Link{relay.base, relay.device, token}); err != nil {
		return nil, err
	}
	return Result{"ok": true, "device_id": relay.device, "saved": true}, nil
}
