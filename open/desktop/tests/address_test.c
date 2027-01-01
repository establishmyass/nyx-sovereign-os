#include "../src/address_check.h"
#include <assert.h>
#include <stdio.h>

int main(void) {
    char out[256];
    char err[256];

    // 1. Bare domain upgrades to https://
    assert(nyx_normalize_server_origin("nyx.example.top", out, sizeof(out), err, sizeof(err)));
    assert(strcmp(out, "https://nyx.example.top") == 0);

    // 2. Claim URL strips query/path when saving persistent origin
    assert(nyx_normalize_server_origin("https://Nyx.Example.TOP/?claim=secret123", out, sizeof(out), err, sizeof(err)));
    assert(strcmp(out, "https://nyx.example.top") == 0);

    // 3. Remote cleartext http:// MUST be rejected
    assert(!nyx_normalize_server_origin("http://nyx.example.top", out, sizeof(out), err, sizeof(err)));

    // 4. Localhost allows http://
    assert(nyx_normalize_server_origin("localhost:3080", out, sizeof(out), err, sizeof(err)));
    assert(strcmp(out, "http://localhost:3080") == 0);

    // 5. Embedded credentials, quotes, whitespace, shell metachars & control chars rejected
    assert(!nyx_normalize_server_origin("https://user:pass@nyx.example.top", out, sizeof(out), err, sizeof(err)));
    assert(!nyx_normalize_server_origin("https://nyx.example.top\\evil", out, sizeof(out), err, sizeof(err)));
    assert(!nyx_normalize_server_origin("https://nyx.example.top \"--evil\"", out, sizeof(out), err, sizeof(err)));
    assert(!nyx_normalize_server_origin("https://nyx.example.top;id", out, sizeof(out), err, sizeof(err)));
    assert(!nyx_normalize_server_origin("https://nyx.example.top`id`", out, sizeof(out), err, sizeof(err)));
    assert(!nyx_normalize_server_origin("https://nyx.example.top'evil'", out, sizeof(out), err, sizeof(err)));

    // 6. Origin boundary checks
    assert(nyx_is_on_server("https://nyx.example.top/api/v1/health", "https://nyx.example.top"));
    assert(!nyx_is_on_server("https://nyx.example.top.evil.com/", "https://nyx.example.top"));

    // 7. External opener blocks claim= leaks and dangerous schemes
    assert(nyx_may_open_outside("https://github.com/example"));
    assert(nyx_may_open_outside("mailto:ops@example.com"));
    assert(!nyx_may_open_outside("https://nyx.example.top/?claim=abc"));
    assert(!nyx_may_open_outside("https://github.com/foo \"bar\""));
    assert(!nyx_may_open_outside("file:///etc/passwd"));

    printf("address_test: ALL 7 SECURITY CHECKS PASSED\n");
    return 0;
}
