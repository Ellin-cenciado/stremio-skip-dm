// stremio-dm: pass the X11 display to libmpv's render API.
//
// Stremio's QtWebEngine shell creates its libmpv render context without
// MPV_RENDER_PARAM_X11_DISPLAY. MPV's VA-API dmabuf interop then cannot create a
// VA display and falls back to software decoding (or vaapi-copy). Injecting the
// X11 display lets VA-API zero-copy work with the embedded player.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <cstdlib>
#include <X11/Xlib.h>
#include <mpv/render.h>

typedef int (*CreateFn)(mpv_render_context**, mpv_handle*, mpv_render_param*);

extern "C" int mpv_render_context_create(mpv_render_context** res, mpv_handle* mpv, mpv_render_param* params) {
  static CreateFn real = reinterpret_cast<CreateFn>(dlsym(RTLD_NEXT, "mpv_render_context_create"));
  static Display* display = nullptr;
  static bool tried = false;
  if (!tried) {
    tried = true;
    const char* name = std::getenv("DISPLAY");
    if (name && *name) display = XOpenDisplay(name);
  }

  if (!real) return -1;
  if (!params || !display) return real(res, mpv, params);

  mpv_render_param out[32];
  int count = 0;
  bool hasX11 = false;
  for (int i = 0; i < 31 && params[i].type != MPV_RENDER_PARAM_INVALID; ++i) {
    out[count++] = params[i];
    if (params[i].type == MPV_RENDER_PARAM_X11_DISPLAY) hasX11 = true;
  }
  if (!hasX11) {
    out[count].type = MPV_RENDER_PARAM_X11_DISPLAY;
    out[count].data = display;
    ++count;
  }
  out[count].type = MPV_RENDER_PARAM_INVALID;
  out[count].data = nullptr;
  return real(res, mpv, out);
}
