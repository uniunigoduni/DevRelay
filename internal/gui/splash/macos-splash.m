#import <Cocoa/Cocoa.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/stat.h>

static volatile sig_atomic_t g_should_exit = 0;

static void handle_term(int sig) {
  (void)sig;
  g_should_exit = 1;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    const char *signal_file = (argc > 1 && argv[1][0] != '\0') ? argv[1] : NULL;
    double timeout_sec = (argc > 2) ? atof(argv[2]) : 25.0;
    if (timeout_sec <= 0.0 || timeout_sec > 120.0) timeout_sec = 25.0;

    signal(SIGTERM, handle_term);
    signal(SIGINT, handle_term);

    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];

    NSScreen *screen = [NSScreen mainScreen];
    if (!screen) return 0;
    NSRect visible = [screen visibleFrame];
    CGFloat w = 272.0, h = 84.0;
    NSRect frame = NSMakeRect(
      NSMidX(visible) - w / 2.0,
      NSMidY(visible) - h / 2.0,
      w, h
    );

    NSPanel *panel = [[NSPanel alloc]
      initWithContentRect:frame
                styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
                  backing:NSBackingStoreBuffered
                    defer:NO];
    [panel setLevel:NSFloatingWindowLevel];
    [panel setOpaque:NO];
    [panel setBackgroundColor:[NSColor clearColor]];
    [panel setHasShadow:YES];
    [panel setIgnoresMouseEvents:YES];
    [panel setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorTransient];

    NSView *content = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];
    content.wantsLayer = YES;
    content.layer.cornerRadius = 12.0;
    content.layer.backgroundColor = [NSColor colorWithSRGBRed:0.067 green:0.094 blue:0.153 alpha:0.96].CGColor;
    content.layer.borderWidth = 1.0;
    content.layer.borderColor = [NSColor colorWithSRGBRed:0.200 green:0.255 blue:0.333 alpha:0.90].CGColor;

    NSTextField *title = [NSTextField labelWithString:@"DevRelay"];
    title.frame = NSMakeRect(20, 42, w - 40, 24);
    title.font = [NSFont systemFontOfSize:15.0 weight:NSFontWeightSemibold];
    title.textColor = [NSColor colorWithSRGBRed:0.945 green:0.961 blue:0.976 alpha:1.0];
    [content addSubview:title];

    NSTextField *sub = [NSTextField labelWithString:@"Starting..."];
    sub.frame = NSMakeRect(20, 18, w - 40, 20);
    sub.font = [NSFont systemFontOfSize:12.5 weight:NSFontWeightRegular];
    sub.textColor = [NSColor colorWithSRGBRed:0.580 green:0.639 blue:0.722 alpha:1.0];
    [content addSubview:sub];

    [panel setContentView:content];
    [panel orderFrontRegardless];

    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout_sec];
    NSTimer *timer = [NSTimer scheduledTimerWithTimeInterval:0.025 repeats:YES block:^(NSTimer * _Nonnull t) {
      struct stat st;
      if (g_should_exit ||
          (signal_file && stat(signal_file, &st) == 0) ||
          [[NSDate date] compare:deadline] != NSOrderedAscending) {
        [t invalidate];
        [panel orderOut:nil];
        [app stop:nil];
        NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                           location:NSZeroPoint
                                      modifierFlags:0
                                          timestamp:0
                                       windowNumber:0
                                            context:nil
                                            subtype:0
                                              data1:0
                                              data2:0];
        [app postEvent:wake atStart:YES];
      }
    }];
    (void)timer;

    [app run];
  }
  return 0;
}
