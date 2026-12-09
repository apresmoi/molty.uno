/* pkg_cache.c: the parsed scene packages, most recent first (pkg_cache.h) */
#include "pkg_cache.h"

#include <string.h>

pkg_t *pkg_cache_get(pkg_cache_t *c, const char *id)
{
    for (int i = 0; i < PKG_CACHE_N && c->p[i]; i++) {
        if (strcmp(c->p[i]->id, id)) continue;
        pkg_t *p = c->p[i];
        memmove(&c->p[1], &c->p[0], sizeof(c->p[0]) * (size_t)i);
        return c->p[0] = p;
    }
    return NULL;
}

void pkg_cache_drop(pkg_cache_t *c, const char *id)
{
    int n = 0;
    for (int i = 0; i < PKG_CACHE_N && c->p[i]; i++) {
        if (!id || !strcmp(c->p[i]->id, id)) pkg_unref(c->p[i]);
        else c->p[n++] = c->p[i];
    }
    for (int i = n; i < PKG_CACHE_N; i++) c->p[i] = NULL;
}

void pkg_cache_put(pkg_cache_t *c, pkg_t *p)
{
    pkg_cache_drop(c, p->id);
    if (c->p[PKG_CACHE_N - 1]) pkg_unref(c->p[PKG_CACHE_N - 1]);
    memmove(&c->p[1], &c->p[0], sizeof(c->p[0]) * (PKG_CACHE_N - 1));
    c->p[0] = p;
    size_t bytes = 0;
    for (int i = 0; i < PKG_CACHE_N && c->p[i]; i++) {
        bytes += c->p[i]->cap;
        if (!i || bytes <= PKG_CACHE_BYTES) continue;
        for (int k = i; k < PKG_CACHE_N && c->p[k]; k++) { pkg_unref(c->p[k]); c->p[k] = NULL; }
        break;
    }
}
