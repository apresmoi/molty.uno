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

func readLegacyLink(dir string) (*Link, error) {
	data, err := os.ReadFile(filepath.Join(dir, "link.json"))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("read relay link: %w", err)
	}
	var link Link
	if err := json.Unmarshal(data, &link); err != nil {
		return nil, fmt.Errorf("read relay link: %w", err)
	}
	return &link, nil
}

func resolveConfig(cfg Config) (Config, error) {
	// An explicit direct URL remains an escape hatch from a saved relay link.
	if cfg.Relay == "" && cfg.PrivateLink == nil && cfg.Kid == "" && (strings.HasPrefix(cfg.Device, "http://") || strings.HasPrefix(cfg.Device, "https://")) {
		return cfg, nil
	}
	if cfg.SkipPin {
		if cfg.Relay == "" {
			cfg.Relay = os.Getenv("MOLTY_RELAY")
		}
		if cfg.Device == "" {
			cfg.Device = os.Getenv("MOLTY_DEVICE")
		}
		if cfg.Token == "" {
			cfg.Token = os.Getenv("MOLTY_TOKEN")
		}
		if cfg.Kid == "" {
			cfg.Kid = os.Getenv("MOLTY_KID")
		}
		if cfg.Relay != "" {
			canonRelay, err := canonicalizeRelayURL(cfg.Relay)
			if err != nil {
				return cfg, err
			}
			cfg.Relay = canonRelay
		}
		if cfg.Device != "" {
			if err := validateDeviceID(cfg.Device); err != nil {
				return cfg, err
			}
		}
		if cfg.Token != "" {
			if err := validateToken(cfg.Token); err != nil {
				return cfg, err
			}
		}
		if cfg.Kid != "" {
			if err := validateKid(cfg.Kid); err != nil {
				return cfg, err
			}
		}
		return cfg, nil
	}
	if cfg.PrivateLink != nil {
		pl := *cfg.PrivateLink
		plRelay, err := canonicalizeRelayURL(pl.Relay)
		if err != nil {
			return cfg, &ResolveError{Code: "invalid_link", Message: fmt.Sprintf("private link %s-%s has invalid relay URL: %v", pl.DeviceID, pl.Kid, err)}
		}
		if err := validateDeviceID(pl.DeviceID); err != nil {
			return cfg, &ResolveError{Code: "invalid_link", Message: err.Error()}
		}
		if err := validateKid(pl.Kid); err != nil {
			return cfg, &ResolveError{Code: "invalid_link", Message: err.Error()}
		}
		relay := firstNonEmpty(cfg.Relay, os.Getenv("MOLTY_RELAY"))
		device := firstNonEmpty(cfg.Device, os.Getenv("MOLTY_DEVICE"))
		token := firstNonEmpty(cfg.Token, os.Getenv("MOLTY_TOKEN"))
		kid := firstNonEmpty(cfg.Kid, os.Getenv("MOLTY_KID"))
		if relay != "" {
			canonRelay, err := canonicalizeRelayURL(relay)
			if err != nil {
				return cfg, err
			}
			relay = canonRelay
		}
		if device != "" {
			if err := validateDeviceID(device); err != nil {
				return cfg, err
			}
		}
		if token != "" {
			if err := validateToken(token); err != nil {
				return cfg, err
			}
		}
		if kid != "" {
			if err := validateKid(kid); err != nil {
				return cfg, err
			}
		}
		if device != "" && device != pl.DeviceID {
			return cfg, &ResolveError{Code: "device_mismatch", Message: fmt.Sprintf("device %q does not match private link device %q", device, pl.DeviceID)}
		}
		if kid != "" && kid != pl.Kid {
			return cfg, &ResolveError{Code: "kid_mismatch", Message: fmt.Sprintf("kid %q does not match private link kid %q", kid, pl.Kid)}
		}
		if relay != "" && relay != plRelay {
			return cfg, &ResolveError{Code: "relay_mismatch", Message: fmt.Sprintf("relay %q does not match private link relay %q", relay, plRelay)}
		}
		savedToken := ""
		if _, tp, _, err := privateLinkPaths(pl.DeviceID, pl.Kid); err == nil {
			if tb, rerr := os.ReadFile(tp); rerr == nil {
				tok := trimSingleLineEnding(string(tb))
				if isValidToken(tok) {
					savedToken = tok
				}
			}
		}
		if token == "" {
			token = savedToken
		} else if savedToken != "" && token != savedToken {
			return cfg, &ResolveError{Code: "auth_mismatch", Message: fmt.Sprintf("token does not match saved private link %s-%s; refusing unsealed fallback", pl.DeviceID, pl.Kid)}
		}
		if token == "" {
			return cfg, &ResolveError{Code: "auth_missing", Message: fmt.Sprintf("private link %s-%s is missing its agent token; refusing unsealed fallback", pl.DeviceID, pl.Kid)}
		}
		pl.Relay = plRelay
		cfg.PrivateLink = &pl
		cfg.Relay, cfg.Device, cfg.Token, cfg.Kid = plRelay, pl.DeviceID, token, pl.Kid
		return cfg, nil
	}
	target, err := resolveTarget(TargetInput{
		Relay:  cfg.Relay,
		Device: cfg.Device,
		Token:  cfg.Token,
		Kid:    cfg.Kid,
	})
	if err != nil {
		return cfg, err
	}
	cfg.Relay = target.Relay
	cfg.Device = target.Device
	cfg.Token = target.Token
	cfg.Kid = target.Kid
	cfg.PrivateLink = target.PrivateLink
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
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	if isValidDeviceID(link.Device) {
		if err := saveSelectedDevice(filepath.Dir(path), link.Device); err != nil {
			return err
		}
	}
	return nil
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
