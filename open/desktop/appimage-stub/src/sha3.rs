//! Minimal pure-stdlib NIST FIPS 202 SHA3-512 (Keccak-f[1600], rate = 576 bits / 72 bytes).
//! Zero external crates.

const RATE: usize = 72;

const RC: [u64; 24] = [
    0x0000000000000001, 0x0000000000008082, 0x800000000000808a, 0x8000000080008000,
    0x000000000000808b, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008a, 0x0000000000000088, 0x0000000080008009, 0x000000008000000a,
    0x000000008000808b, 0x800000000000008b, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800a, 0x800000008000000a,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
];

const RHO: [u32; 24] = [
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
    27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];

const PI: [usize; 24] = [
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
    15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];

pub struct Sha3_512 {
    state: [u64; 25],
    buf: [u8; RATE],
    pos: usize,
}

impl Sha3_512 {
    pub fn new() -> Self {
        Self { state: [0u64; 25], buf: [0u8; RATE], pos: 0 }
    }

    pub fn update(&mut self, mut input: &[u8]) {
        while !input.is_empty() {
            let take = (RATE - self.pos).min(input.len());
            self.buf[self.pos..self.pos + take].copy_from_slice(&input[..take]);
            self.pos += take;
            input = &input[take..];
            if self.pos == RATE {
                self.absorb_block();
                self.pos = 0;
            }
        }
    }

    pub fn finalize(mut self) -> [u8; 64] {
        // FIPS 202 domain separation suffix 0x06 .. 0x80
        self.buf[self.pos..].fill(0);
        self.buf[self.pos] ^= 0x06;
        self.buf[RATE - 1] ^= 0x80;
        self.absorb_block();

        let mut out = [0u8; 64];
        for i in 0..8 {
            out[i * 8..(i + 1) * 8].copy_from_slice(&self.state[i].to_le_bytes());
        }
        out
    }

    fn absorb_block(&mut self) {
        for i in 0..(RATE / 8) {
            let lane = u64::from_le_bytes([
                self.buf[i * 8], self.buf[i * 8 + 1], self.buf[i * 8 + 2], self.buf[i * 8 + 3],
                self.buf[i * 8 + 4], self.buf[i * 8 + 5], self.buf[i * 8 + 6], self.buf[i * 8 + 7],
            ]);
            self.state[i] ^= lane;
        }
        keccak_f1600(&mut self.state);
    }
}

fn keccak_f1600(st: &mut [u64; 25]) {
    for &rc in &RC {
        let mut c = [0u64; 5];
        for x in 0..5 {
            c[x] = st[x] ^ st[x + 5] ^ st[x + 10] ^ st[x + 15] ^ st[x + 20];
        }
        for x in 0..5 {
            let d = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
            for y in (0..25).step_by(5) {
                st[x + y] ^= d;
            }
        }
        let mut cur = st[1];
        for i in 0..24 {
            let j = PI[i];
            let tmp = st[j];
            st[j] = cur.rotate_left(RHO[i]);
            cur = tmp;
        }
        for y in (0..25).step_by(5) {
            let t = [st[y], st[y + 1], st[y + 2], st[y + 3], st[y + 4]];
            for x in 0..5 {
                st[y + x] = t[x] ^ ((!t[(x + 1) % 5]) & t[(x + 2) % 5]);
            }
        }
        st[0] ^= rc;
    }
}

pub fn to_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nist_fips_202_sha3_512_vectors() {
        // Official NIST FIPS 202 empty string vector
        let h_empty = Sha3_512::new().finalize();
        assert_eq!(
            to_hex(&h_empty),
            "a69f73cca23a9ac5c8b567dc185a756e97c982164fe25859e0d1dcc1475c80a615b2123af1f5f94c11e3e9402c3ac558f500199d95b6d3e301758586281dcd26"
        );

        // Official NIST FIPS 202 "abc" vector
        let mut h = Sha3_512::new();
        h.update(b"abc");
        assert_eq!(
            to_hex(&h.finalize()),
            "b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0"
        );
    }
}
