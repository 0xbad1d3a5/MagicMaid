// Turns one image into plain pixels. It runs in a throwaway container, so a malicious image can't do anything outside
// it, and Teto makes a new image from what comes out.
//
// Input: a PNG, JPEG or WebP on stdin, and the longest side the result may have.
// Output: the original width and height, the new width and height (4 bytes each), and then the pixels as RGBA.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"strconv"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const (
	maxBytes  = 20 << 20
	maxPixels = 24_000_000
	timeLimit = 9 * time.Second
)

func fail(why string) {
	fmt.Fprintln(os.Stderr, why)
	os.Exit(1)
}

func main() {
	// Teto stops waiting after 10 seconds, but that alone wouldn't end the container.
	time.AfterFunc(timeLimit, func() { fail("it took too long") })
	if len(os.Args) != 2 {
		fail("usage: pixels <longest side>")
	}
	longest, err := strconv.Atoi(os.Args[1])
	if err != nil || longest < 1 {
		fail("usage: pixels <longest side>")
	}
	data, err := io.ReadAll(io.LimitReader(os.Stdin, maxBytes+1))
	if err != nil || len(data) > maxBytes {
		fail("the file is too large")
	}
	size, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		fail("it isn't a PNG, JPEG or WebP image")
	}
	if size.Width < 1 || size.Height < 1 || size.Width > maxPixels/size.Height {
		fail("the image has too many pixels")
	}
	source, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		fail("the image is damaged")
	}

	width, height := size.Width, size.Height
	if side := max(width, height); side > longest {
		width, height = max(1, width*longest/side), max(1, height*longest/side)
	}
	result := image.NewNRGBA(image.Rect(0, 0, width, height))
	if width == size.Width {
		draw.Draw(result, result.Bounds(), source, source.Bounds().Min, draw.Src)
	} else {
		draw.CatmullRom.Scale(result, result.Bounds(), source, source.Bounds(), draw.Src, nil)
	}
	header := []uint32{uint32(size.Width), uint32(size.Height), uint32(width), uint32(height)}
	if binary.Write(os.Stdout, binary.BigEndian, header) != nil {
		os.Exit(1)
	}
	if _, err := os.Stdout.Write(result.Pix); err != nil {
		os.Exit(1)
	}
}
