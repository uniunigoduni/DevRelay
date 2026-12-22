#include <dlfcn.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

typedef void Display;
typedef unsigned long Window;
typedef unsigned long Drawable;
typedef unsigned long Colormap;
typedef void *GC;
typedef struct { int unused; } Visual;
typedef struct {
  unsigned long background_pixmap;
  unsigned long background_pixel;
  unsigned long border_pixmap;
  unsigned long border_pixel;
  int bit_gravity;
  int win_gravity;
  int backing_store;
  unsigned long backing_planes;
  unsigned long backing_pixel;
  int save_under;
  long event_mask;
  long do_not_propagate_mask;
  int override_redirect;
  Colormap colormap;
  unsigned long cursor;
} XSetWindowAttributes;

typedef union {
  int type;
  long pad[24];
} XEvent;

static volatile sig_atomic_t g_should_exit = 0;

static void handle_term(int sig) {
  (void)sig;
  g_should_exit = 1;
}

static double monotonic_sec(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

int main(int argc, char **argv) {
  const char *display_env = getenv("DISPLAY");
  if (!display_env || !display_env[0]) return 0;

  const char *signal_file = (argc > 1 && argv[1][0] != '\0') ? argv[1] : NULL;
  double timeout_sec = (argc > 2) ? atof(argv[2]) : 25.0;
  if (timeout_sec <= 0.0 || timeout_sec > 120.0) timeout_sec = 25.0;

  signal(SIGTERM, handle_term);
  signal(SIGINT, handle_term);

  void *x11 = dlopen("libX11.so.6", RTLD_LAZY);
  if (!x11) return 0;

  Display *(*pXOpenDisplay)(const char *) = dlsym(x11, "XOpenDisplay");
  int (*pXDefaultScreen)(Display *) = dlsym(x11, "XDefaultScreen");
  Window (*pXRootWindow)(Display *, int) = dlsym(x11, "XRootWindow");
  int (*pXDisplayWidth)(Display *, int) = dlsym(x11, "XDisplayWidth");
  int (*pXDisplayHeight)(Display *, int) = dlsym(x11, "XDisplayHeight");
  Window (*pXCreateWindow)(Display *, Window, int, int, unsigned int, unsigned int, unsigned int, int, unsigned int, Visual *, unsigned long, XSetWindowAttributes *) = dlsym(x11, "XCreateWindow");
  int (*pXMapRaised)(Display *, Window) = dlsym(x11, "XMapRaised");
  GC (*pXCreateGC)(Display *, Drawable, unsigned long, void *) = dlsym(x11, "XCreateGC");
  int (*pXSetForeground)(Display *, GC, unsigned long) = dlsym(x11, "XSetForeground");
  int (*pXDrawString)(Display *, Drawable, GC, int, int, const char *, int) = dlsym(x11, "XDrawString");
  int (*pXFlush)(Display *) = dlsym(x11, "XFlush");
  int (*pXPending)(Display *) = dlsym(x11, "XPending");
  int (*pXNextEvent)(Display *, XEvent *) = dlsym(x11, "XNextEvent");
  int (*pXDestroyWindow)(Display *, Window) = dlsym(x11, "XDestroyWindow");
  int (*pXCloseDisplay)(Display *) = dlsym(x11, "XCloseDisplay");

  if (!pXOpenDisplay || !pXDefaultScreen || !pXRootWindow || !pXDisplayWidth || !pXDisplayHeight ||
      !pXCreateWindow || !pXMapRaised || !pXCreateGC || !pXSetForeground ||
      !pXDrawString || !pXFlush || !pXPending || !pXNextEvent || !pXDestroyWindow || !pXCloseDisplay) {
    dlclose(x11);
    return 0;
  }

  Display *dpy = pXOpenDisplay(NULL);
  if (!dpy) {
    dlclose(x11);
    return 0;
  }

  int screen = pXDefaultScreen(dpy);
  Window root = pXRootWindow(dpy, screen);
  int sw = pXDisplayWidth(dpy, screen);
  int sh = pXDisplayHeight(dpy, screen);
  unsigned int w = 264, h = 76;
  int x = (sw > (int)w) ? (sw - (int)w) / 2 : 0;
  int y = (sh > (int)h) ? (sh - (int)h) / 2 : 0;

  XSetWindowAttributes attrs;
  memset(&attrs, 0, sizeof(attrs));
  int dark = (argc > 3 && strcmp(argv[3], "dark") == 0);
  unsigned long bg_pixel = dark ? 0x000000UL : 0xffffffUL;
  unsigned long border_pixel = dark ? 0x3a3a3aUL : 0xd4d4d4UL;
  unsigned long text_pixel = dark ? 0xd6d6d6UL : 0x2b2b2bUL;
  unsigned long muted_pixel = dark ? 0x8a8a8aUL : 0x707070UL;
  attrs.background_pixel = bg_pixel;
  attrs.border_pixel = border_pixel;
  attrs.event_mask = 1L << 15; /* ExposureMask */
  attrs.override_redirect = 1;

  /* CWBackPixel (1<<1) | CWBorderPixel (1<<3) | CWOverrideRedirect (1<<9) | CWEventMask (1<<11) */
  Window win = pXCreateWindow(
    dpy, root, x, y, w, h, 1, 0, 1, NULL,
    (1UL << 1) | (1UL << 3) | (1UL << 9) | (1UL << 11),
    &attrs
  );
  pXMapRaised(dpy, win);

  GC gc = pXCreateGC(dpy, win, 0, NULL);
  const char *title = "DevRelay";
  const char *sub = "Starting...";

  pXSetForeground(dpy, gc, text_pixel);
  pXDrawString(dpy, win, gc, 22, 34, title, (int)strlen(title));
  pXSetForeground(dpy, gc, muted_pixel);
  pXDrawString(dpy, win, gc, 22, 58, sub, (int)strlen(sub));
  pXFlush(dpy);

  double deadline = monotonic_sec() + timeout_sec;
  struct stat st;
  while (!g_should_exit && monotonic_sec() < deadline) {
    if (signal_file && stat(signal_file, &st) == 0) break;
    while (pXPending(dpy) > 0) {
      XEvent ev;
      pXNextEvent(dpy, &ev);
      if (ev.type == 12) { /* Expose */
        pXSetForeground(dpy, gc, text_pixel);
        pXDrawString(dpy, win, gc, 22, 34, title, (int)strlen(title));
        pXSetForeground(dpy, gc, muted_pixel);
        pXDrawString(dpy, win, gc, 22, 58, sub, (int)strlen(sub));
        pXFlush(dpy);
      }
    }
    usleep(25000);
  }

  pXDestroyWindow(dpy, win);
  pXFlush(dpy);
  pXCloseDisplay(dpy);
  dlclose(x11);
  return 0;
}
