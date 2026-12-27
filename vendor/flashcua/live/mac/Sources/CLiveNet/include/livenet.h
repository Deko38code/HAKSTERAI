#pragma once
#include <stdint.h>
#include <zlib.h>
typedef struct Link Link;
typedef struct { uint32_t kind, id; uint64_t len, took_us; } LnInfo;
Link *ln_connect(const char *relay);
uint32_t ln_send(const Link *l, uint32_t kind, const uint8_t *data, uint64_t len);
int32_t ln_recv(const Link *l, uint8_t *buf, uint64_t cap, uint64_t wait_us, LnInfo *info);
uint64_t ln_waiting(const Link *l);
uint64_t ln_rate(const Link *l);
uint64_t ln_rtt_us(const Link *l);
void ln_close(Link *l);
