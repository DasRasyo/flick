// Command devsign helps script local scenarios: it prints the public key of
// a link seed, or signs a Flick claim message with it.
//
//	devsign pub <seedHex>
//	devsign sign <seedHex> <chainId> <realmPath> <envelopeId> <toBech32>
package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"fmt"
	"os"
)

func usage() {
	fmt.Fprintln(os.Stderr, "usage: devsign pub <seedHex>\n       devsign sign <seedHex> <chainId> <realmPath> <envelopeId> <toBech32>")
	os.Exit(2)
}

func main() {
	if len(os.Args) < 3 || (os.Args[1] == "sign" && len(os.Args) != 7) || (os.Args[1] == "pub" && len(os.Args) != 3) || (os.Args[1] != "pub" && os.Args[1] != "sign") {
		usage()
	}
	seed, err := hex.DecodeString(os.Args[2])
	if err != nil || len(seed) != 32 {
		fmt.Fprintln(os.Stderr, "seed must be 32 bytes hex")
		os.Exit(1)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := hex.EncodeToString(priv.Public().(ed25519.PublicKey))
	switch os.Args[1] {
	case "pub":
		fmt.Println(pub)
	case "sign":
		msg := "flick-claim:" + os.Args[3] + ":" + os.Args[4] + ":" + os.Args[5] + ":" + pub + ":" + os.Args[6]
		fmt.Println(hex.EncodeToString(ed25519.Sign(priv, []byte(msg))))
	}
}
