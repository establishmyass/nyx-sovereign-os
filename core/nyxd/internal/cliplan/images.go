package cliplan

import (
	"encoding/base64"
	"fmt"
	"os"
	"strings"

	"nyx.sovereign/core/nyxd/internal/llm"
)

// Image input per CLI, checked with the versions of December 2026:
//   - Claude Code 2.1: content blocks in --input-format stream-json.
//   - Codex 0.180: image items in the app-server protocol, --image for `codex exec`.
//   - Grok Build 2.0: only --prompt-json on the command line. Linux limits one argument to 128 KiB
//     and shows it to other processes, so it cannot carry images.
//   - Antigravity 1.6: stream-json accepts content blocks of type "text" only.
func acceptsImages(vendor string) bool {
	return vendor == "cc" || vendor == "codex"
}

// firstForwardedImage is the index of the first message whose images are sent: the owner's latest
// message and the tool results that follow it.
func firstForwardedImage(msgs []llm.Message) int {
	return max(llm.ActiveTurnStart(msgs)-1, 0)
}

func forwardedImages(msgs []llm.Message) []llm.ImageBlock {
	var out []llm.ImageBlock
	for _, m := range msgs[firstForwardedImage(msgs):] {
		for _, img := range m.Images {
			if img.DataB64 == "" {
				continue
			}
			if img.MimeType == "" {
				img.MimeType = "image/jpeg"
			}
			out = append(out, img)
		}
	}
	return out
}

// checkImageSupport refuses a message with an image that the CLI would never see. Images in tool
// results do not stop the turn: the transcript tells the model that they were left out.
func checkImageSupport(vendor string, msgs []llm.Message) error {
	if acceptsImages(vendor) {
		return nil
	}
	start := llm.ActiveTurnStart(msgs)
	if start == 0 {
		return nil
	}
	for _, img := range msgs[start-1].Images {
		if img.DataB64 != "" {
			return fmt.Errorf("%s cannot receive images through its command line; remove the image, or choose a Claude Code, Codex or API model for this message", vendorSpecs[vendor].Label)
		}
	}
	return nil
}

// writeImageFiles stores images for a CLI that reads them from disk. The caller removes the files.
func writeImageFiles(dir string, images []llm.ImageBlock) ([]string, error) {
	var paths []string
	for _, img := range images {
		raw, err := base64.StdEncoding.DecodeString(img.DataB64)
		if err != nil {
			return paths, fmt.Errorf("image %q is not valid base64: %w", img.Name, err)
		}
		ext := map[string]string{"image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}[strings.ToLower(img.MimeType)]
		if ext == "" {
			ext = ".jpg"
		}
		f, err := os.CreateTemp(dir, ".nyx-image-*"+ext)
		if err != nil {
			return paths, err
		}
		paths = append(paths, f.Name())
		_, err = f.Write(raw)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return paths, err
		}
	}
	return paths, nil
}
