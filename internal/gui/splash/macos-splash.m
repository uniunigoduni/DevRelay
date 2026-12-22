#import <Cocoa/Cocoa.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static volatile sig_atomic_t g_should_exit = 0;

static void handle_term(int sig) {
  (void)sig;
  g_should_exit = 1;
}

static NSFont *devrelay_mono_font(CGFloat size, NSFontWeight weight) {
  NSString *name = (weight >= NSFontWeightSemibold) ? @"NotoSansMono-SemiBold" : @"NotoSansMono-Regular";
  NSFont *font = [NSFont fontWithName:name size:size];
  if (!font) font = [NSFont fontWithName:@"Noto Sans Mono" size:size];
  if (!font) font = [NSFont monospacedSystemFontOfSize:size weight:weight];
  return font;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    const char *signal_file = (argc > 1 && argv[1][0] != '\0') ? argv[1] : NULL;
    double timeout_sec = (argc > 2) ? atof(argv[2]) : 25.0;
    if (timeout_sec <= 0.0 || timeout_sec > 120.0) timeout_sec = 25.0;
    BOOL dark_theme = (argc > 3 && strcmp(argv[3], "dark") == 0);

    signal(SIGTERM, handle_term);
    signal(SIGINT, handle_term);

    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];

    NSScreen *screen = [NSScreen mainScreen];
    if (!screen) return 0;
    NSRect visible = [screen visibleFrame];
    CGFloat w = 264.0, h = 76.0;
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

    NSColor *bgColor = dark_theme
      ? [NSColor colorWithSRGBRed:0.0 green:0.0 blue:0.0 alpha:1.0]
      : [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:1.0];
    NSColor *lineColor = dark_theme
      ? [NSColor colorWithSRGBRed:0.227 green:0.227 blue:0.227 alpha:1.0]
      : [NSColor colorWithSRGBRed:0.831 green:0.831 blue:0.831 alpha:1.0];
    NSColor *textColor = dark_theme
      ? [NSColor colorWithSRGBRed:0.839 green:0.839 blue:0.839 alpha:1.0]
      : [NSColor colorWithSRGBRed:0.169 green:0.169 blue:0.169 alpha:1.0];
    NSColor *mutedColor = dark_theme
      ? [NSColor colorWithSRGBRed:0.541 green:0.541 blue:0.541 alpha:1.0]
      : [NSColor colorWithSRGBRed:0.439 green:0.439 blue:0.439 alpha:1.0];

    NSView *content = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];
    content.wantsLayer = YES;
    content.layer.cornerRadius = 8.0;
    content.layer.backgroundColor = bgColor.CGColor;
    content.layer.borderWidth = 1.0;
    content.layer.borderColor = lineColor.CGColor;

    NSTextField *title = [NSTextField labelWithString:@"DevRelay"];
    title.frame = NSMakeRect(20, 38, w - 40, 22);
    title.font = devrelay_mono_font(14.0, NSFontWeightSemibold);
    title.textColor = textColor;
    [content addSubview:title];

    NSTextField *sub = [NSTextField labelWithString:@"Starting..."];
    sub.frame = NSMakeRect(20, 16, w - 40, 18);
    sub.font = devrelay_mono_font(11.5, NSFontWeightRegular);
    sub.textColor = mutedColor;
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
