package pqcrypto

import (
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/sha3"
	"encoding/binary"
	"errors"
	"hash"
	"math/bits"
)

const (
	// DefaultScryptN is 2^17 (131072), requiring 128 MiB RAM with r=8, p=1.
	DefaultScryptN = 1 << 17
	DefaultScryptR = 8
	DefaultScryptP = 1
	DefaultKeyLen  = 64
)

func salsaXOR(tmp *[16]uint32, inp, out []uint32) {
	w0 := tmp[0] ^ inp[0]
	w1 := tmp[1] ^ inp[1]
	w2 := tmp[2] ^ inp[2]
	w3 := tmp[3] ^ inp[3]
	w4 := tmp[4] ^ inp[4]
	w5 := tmp[5] ^ inp[5]
	w6 := tmp[6] ^ inp[6]
	w7 := tmp[7] ^ inp[7]
	w8 := tmp[8] ^ inp[8]
	w9 := tmp[9] ^ inp[9]
	w10 := tmp[10] ^ inp[10]
	w11 := tmp[11] ^ inp[11]
	w12 := tmp[12] ^ inp[12]
	w13 := tmp[13] ^ inp[13]
	w14 := tmp[14] ^ inp[14]
	w15 := tmp[15] ^ inp[15]

	x0, x1, x2, x3, x4, x5, x6, x7 := w0, w1, w2, w3, w4, w5, w6, w7
	x8, x9, x10, x11, x12, x13, x14, x15 := w8, w9, w10, w11, w12, w13, w14, w15

	for i := 0; i < 8; i += 2 {
		x4 ^= bits.RotateLeft32(x0+x12, 7)
		x8 ^= bits.RotateLeft32(x4+x0, 9)
		x12 ^= bits.RotateLeft32(x8+x4, 13)
		x0 ^= bits.RotateLeft32(x12+x8, 18)

		x9 ^= bits.RotateLeft32(x5+x1, 7)
		x13 ^= bits.RotateLeft32(x9+x5, 9)
		x1 ^= bits.RotateLeft32(x13+x9, 13)
		x5 ^= bits.RotateLeft32(x1+x13, 18)

		x14 ^= bits.RotateLeft32(x10+x6, 7)
		x2 ^= bits.RotateLeft32(x14+x10, 9)
		x6 ^= bits.RotateLeft32(x2+x14, 13)
		x10 ^= bits.RotateLeft32(x6+x2, 18)

		x3 ^= bits.RotateLeft32(x15+x11, 7)
		x7 ^= bits.RotateLeft32(x3+x15, 9)
		x11 ^= bits.RotateLeft32(x7+x3, 13)
		x15 ^= bits.RotateLeft32(x11+x7, 18)

		x1 ^= bits.RotateLeft32(x0+x3, 7)
		x2 ^= bits.RotateLeft32(x1+x0, 9)
		x3 ^= bits.RotateLeft32(x2+x1, 13)
		x0 ^= bits.RotateLeft32(x3+x2, 18)

		x6 ^= bits.RotateLeft32(x5+x4, 7)
		x7 ^= bits.RotateLeft32(x6+x5, 9)
		x4 ^= bits.RotateLeft32(x7+x6, 13)
		x5 ^= bits.RotateLeft32(x4+x7, 18)

		x11 ^= bits.RotateLeft32(x10+x9, 7)
		x8 ^= bits.RotateLeft32(x11+x10, 9)
		x9 ^= bits.RotateLeft32(x8+x11, 13)
		x10 ^= bits.RotateLeft32(x9+x8, 18)

		x12 ^= bits.RotateLeft32(x15+x14, 7)
		x13 ^= bits.RotateLeft32(x12+x15, 9)
		x14 ^= bits.RotateLeft32(x13+x12, 13)
		x15 ^= bits.RotateLeft32(x14+x13, 18)
	}

	x0 += w0
	x1 += w1
	x2 += w2
	x3 += w3
	x4 += w4
	x5 += w5
	x6 += w6
	x7 += w7
	x8 += w8
	x9 += w9
	x10 += w10
	x11 += w11
	x12 += w12
	x13 += w13
	x14 += w14
	x15 += w15

	tmp[0], out[0] = x0, x0
	tmp[1], out[1] = x1, x1
	tmp[2], out[2] = x2, x2
	tmp[3], out[3] = x3, x3
	tmp[4], out[4] = x4, x4
	tmp[5], out[5] = x5, x5
	tmp[6], out[6] = x6, x6
	tmp[7], out[7] = x7, x7
	tmp[8], out[8] = x8, x8
	tmp[9], out[9] = x9, x9
	tmp[10], out[10] = x10, x10
	tmp[11], out[11] = x11, x11
	tmp[12], out[12] = x12, x12
	tmp[13], out[13] = x13, x13
	tmp[14], out[14] = x14, x14
	tmp[15], out[15] = x15, x15
}

func blockMix(tmp *[16]uint32, inp, out []uint32, r int) {
	copy(tmp[:], inp[(2*r-1)*16:])
	for i := 0; i < 2*r; i += 2 {
		salsaXOR(tmp, inp[i*16:], out[i*8:])
		salsaXOR(tmp, inp[i*16+16:], out[i*8+r*16:])
	}
}

func smix(b []byte, r, N int, v, xy []uint32) {
	var tmp [16]uint32
	r32 := r * 32
	x := xy
	y := xy[r32:]

	for i := 0; i < r32; i++ {
		x[i] = binary.LittleEndian.Uint32(b[i*4:])
	}
	for i := 0; i < N; i += 2 {
		copy(v[i*r32:], x[:r32])
		blockMix(&tmp, x, y, r)

		copy(v[(i+1)*r32:], y[:r32])
		blockMix(&tmp, y, x, r)
	}
	mask := uint32(N - 1)
	for i := 0; i < N; i += 2 {
		j := int(x[(2*r-1)*16]&mask) * r32
		for k := 0; k < r32; k++ {
			x[k] ^= v[j+k]
		}
		blockMix(&tmp, x, y, r)

		j = int(y[(2*r-1)*16]&mask) * r32
		for k := 0; k < r32; k++ {
			y[k] ^= v[j+k]
		}
		blockMix(&tmp, y, x, r)
	}
	for i := 0; i < r32; i++ {
		binary.LittleEndian.PutUint32(b[i*4:], x[i])
	}
}

func scryptWithHash[H hash.Hash](h func() H, password, salt []byte, N, r, p, keyLen int) ([]byte, error) {
	if N <= 1 || N&(N-1) != 0 {
		return nil, errors.New("pqcrypto: scrypt N must be a power of 2 > 1")
	}
	if r <= 0 || p <= 0 || keyLen <= 0 {
		return nil, errors.New("pqcrypto: invalid scrypt parameters")
	}
	if uint64(r)*uint64(p) >= 1<<30 || r > (1<<30)/128/p {
		return nil, errors.New("pqcrypto: scrypt parameters overflow")
	}
	b, err := pbkdf2.Key(h, string(password), salt, 1, p*128*r)
	if err != nil {
		return nil, err
	}
	xy := make([]uint32, 64*r)
	v := make([]uint32, 32*N*r)
	for i := 0; i < p; i++ {
		smix(b[i*128*r:], r, N, v, xy)
	}
	return pbkdf2.Key(h, string(password), b, 1, keyLen)
}

// ScryptRFC7914 implements standard RFC 7914 scrypt (PBKDF2-HMAC-SHA256) for test vector validation.
func ScryptRFC7914(password, salt []byte, N, r, p, keyLen int) ([]byte, error) {
	return scryptWithHash(sha256.New, password, salt, N, r, p, keyLen)
}

// ScryptPQ derives a post-quantum-hardened memory-hard key using RFC 7914 ROMix + PBKDF2-HMAC-SHA3-512.
func ScryptPQ(password, salt []byte, N, r, p, keyLen int) ([]byte, error) {
	return scryptWithHash(sha3.New512, password, salt, N, r, p, keyLen)
}
