/*
 * pkg_cache.h: the parsed scene packages a Molty keeps (pkg_cmd.c), most recent first, one reference each. A scene
 * never waits on the store, whose two file opens a read take ~0.3 s idle and over a second under a busy screen (a
 * 219-byte atlas package: 1.25 s). The caller locks.
 */
#pragma once
#include "pkg_parse.h"

#define PKG_CACHE_N     4                  /* the scene packages a Molty holds: astrology, atlas, rhythm, waves */
#define PKG_CACHE_BYTES (1024 * 1024)      /* their arenas together at most (PSRAM): the least recent go past it */

typedef struct { pkg_t *p[PKG_CACHE_N]; } pkg_cache_t;

/** The cached package `id`, moved to the front (the cache's reference: pkg_ref to keep it), or NULL. */
pkg_t *pkg_cache_get(pkg_cache_t *c, const char *id);
/** `p` (its reference taken) in front, in place of its id's; the least recent go past PKG_CACHE_N or PKG_CACHE_BYTES
 *  (never `p` itself). */
void pkg_cache_put(pkg_cache_t *c, pkg_t *p);
/** The entry for `id` dropped (NULL: every one): the store changed under it. */
void pkg_cache_drop(pkg_cache_t *c, const char *id);
