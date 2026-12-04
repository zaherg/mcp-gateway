#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <ServiceManagement/ServiceManagement.h>
#import <UserNotifications/UserNotifications.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>

#define MCP_EXPORT __attribute__((visibility("default")))

static void mcpRunOnMain(void (^block)(void)) {
  if ([NSThread isMainThread]) block();
  else dispatch_sync(dispatch_get_main_queue(), block);
}

// --- Keychain ---
static NSMutableDictionary *mcpKeychainBaseQuery(const char *service, const char *account) {
  NSString *s = [NSString stringWithUTF8String:service], *a = [NSString stringWithUTF8String:account];
  if (!s || !a) return nil;
  return [@{
    (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService: s,
    (__bridge id)kSecAttrAccount: a,
    (__bridge id)kSecAttrSynchronizable: @NO,
  } mutableCopy];
}

MCP_EXPORT int32_t mcp_keychain_get(const char *service, const char *account, uint8_t *buffer, int32_t capacity) {
  if (!service || !account || !buffer || capacity <= 0) return -1;
  @autoreleasepool {
    NSMutableDictionary *query = mcpKeychainBaseQuery(service, account);
    if (!query) return -1;
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (status != errSecSuccess || !result) { if (result) CFRelease(result); return -1; }
    NSData *data = (__bridge_transfer NSData *)result;
    if (data.length > (NSUInteger)capacity) return -2;
    if (data.length > 0) memcpy(buffer, data.bytes, data.length);
    return (int32_t)data.length;
  }
}

MCP_EXPORT int32_t mcp_keychain_set(const char *service, const char *account, const uint8_t *value, int32_t value_len) {
  if (!service || !account || !value || value_len <= 0) return -1;
  @autoreleasepool {
    NSMutableDictionary *query = mcpKeychainBaseQuery(service, account);
    if (!query) return -1;
    NSData *data = [NSData dataWithBytes:value length:(NSUInteger)value_len];
    OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)@{
      (__bridge id)kSecValueData: data,
      (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    });
    if (status == errSecItemNotFound) {
      query[(__bridge id)kSecValueData] = data;
      query[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
      status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
    }
    return status == errSecSuccess ? 0 : -1;
  }
}

// --- Locale ---
// Copies preferred BCP 47 tags ('\n'-separated, NUL-terminated); returns len, -1 invalid, -2 too small.
MCP_EXPORT int mcp_preferred_languages(char *buffer, int capacity) {
  if (!buffer || capacity <= 0) return -1;
  @autoreleasepool {
    const char *utf8 = [[NSLocale preferredLanguages] componentsJoinedByString:@"\n"].UTF8String;
    if (!utf8) return -1;
    size_t length = strlen(utf8);
    if (length >= (size_t)capacity) return -2;
    memcpy(buffer, utf8, length + 1);
    return (int)length;
  }
}

// --- Login Item ---
// Keep bundle identifier synced with PRODUCTION_IDENTIFIER in src/shared/identity.ts.
static BOOL isGatewayBundle(void) {
  return [[[NSBundle mainBundle] bundleIdentifier] isEqualToString:@"dev.srvr.mcpgateway"];
}

MCP_EXPORT int mcp_login_status(void) {
  @autoreleasepool {
    if (!isGatewayBundle()) return -1;
    if (@available(macOS 13.0, *)) return (int)[SMAppService mainAppService].status;
    return -1;
  }
}

MCP_EXPORT int mcp_login_set(int enabled) {
  @autoreleasepool {
    if (!isGatewayBundle()) return -1;
    if (@available(macOS 13.0, *)) {
      SMAppService *svc = [SMAppService mainAppService];
      if ((enabled && svc.status == SMAppServiceStatusEnabled) || (!enabled && svc.status == SMAppServiceStatusNotRegistered)) return 0;
      NSError *error = nil;
      BOOL ok = enabled ? [svc registerAndReturnError:&error] : [svc unregisterAndReturnError:&error];
      return ok ? 0 : 1;
    }
    return -1;
  }
}

// --- Notifications ---
MCP_EXPORT int mcp_post_notification(const char *title_utf8, const char *body_utf8) {
  @autoreleasepool {
    if (!title_utf8 || !body_utf8 || ![NSBundle mainBundle].bundleIdentifier) return -1;
    NSString *title = [NSString stringWithUTF8String:title_utf8], *body = [NSString stringWithUTF8String:body_utf8];
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    if (!title || !body || !center) return -1;
    UNAuthorizationOptions opts = UNAuthorizationOptionAlert | UNAuthorizationOptionSound;
    [center requestAuthorizationWithOptions:opts completionHandler:^(BOOL granted, NSError * _Nullable err) {
      if (!granted || err) return;
      UNMutableNotificationContent *c = [[UNMutableNotificationContent alloc] init];
      c.title = title; c.body = body; c.sound = [UNNotificationSound defaultSound];
      [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:[NSUUID UUID].UUIDString content:c trigger:nil] withCompletionHandler:nil];
    }];
    return 0;
  }
}

// --- Power ---
MCP_EXPORT void *mcp_begin_idle_sleep_assertion(void) {
  @autoreleasepool {
    return (__bridge_retained void *)[[NSProcessInfo processInfo] beginActivityWithOptions:NSActivityIdleSystemSleepDisabled reason:@"MCP Gateway is listening for clients"];
  }
}

MCP_EXPORT void mcp_end_idle_sleep_assertion(void *activity) {
  @autoreleasepool { [[NSProcessInfo processInfo] endActivity:(__bridge_transfer id)activity]; }
}

// --- Signals ---
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "Signal intent must be lock-free");
static atomic_int quitSignal = 0;
static void markQuitSignal(int value) { (void)value; atomic_store_explicit(&quitSignal, 1, memory_order_relaxed); }

MCP_EXPORT int mcp_quit_signal_install(void) {
  __block int result = 0;
  // Install on the main queue after Electrobun sets SIG_IGN so it cannot overwrite our handler.
  // Run inline on the main thread instead of deadlocking; the SIG_IGN check reports early calls.
  mcpRunOnMain(^{
    struct sigaction prevInt, prevTerm, observer = {0};
    if (sigaction(SIGINT, NULL, &prevInt) != 0 || sigaction(SIGTERM, NULL, &prevTerm) != 0) { result = -1; return; }
    if (prevInt.sa_handler == markQuitSignal && prevTerm.sa_handler == markQuitSignal) return;
    if (prevInt.sa_handler != SIG_IGN || prevTerm.sa_handler != SIG_IGN) { result = -1; return; }
    observer.sa_handler = markQuitSignal;
    observer.sa_flags = SA_RESTART;
    sigemptyset(&observer.sa_mask);
    if (sigaction(SIGINT, &observer, NULL) != 0) { result = -1; return; }
    if (sigaction(SIGTERM, &observer, NULL) != 0) { sigaction(SIGINT, &prevInt, NULL); result = -1; }
  });
  return result;
}

MCP_EXPORT int mcp_quit_signal_requested(void) { return atomic_load_explicit(&quitSignal, memory_order_relaxed); }

// --- Tray Indicator ---
static __weak NSButton *cachedStatusButton = nil;
static NSString *cachedGlyphPath = nil;
static double cachedGlyphSize = 0;
static NSImage *cachedStoppedImage = nil, *cachedRunningImage = nil;

static NSButton *findStatusButton(NSView *view) {
  if ([NSStringFromClass([view class]) isEqualToString:@"NSStatusBarButton"]) return (NSButton *)view;
  for (NSView *child in view.subviews) {
    NSButton *found = findStatusButton(child);
    if (found) return found;
  }
  return nil;
}

static NSButton *resolveStatusButton(void) {
  NSButton *cached = cachedStatusButton;
  if (cached && cached.window) return cached;
  for (NSWindow *w in NSApp.windows) {
    NSButton *b = findStatusButton(w.contentView);
    if (b) return cachedStatusButton = b;
  }
  return nil;
}

@protocol MCPStatusItemHolder <NSObject>
@optional
- (NSStatusItem *)statusItem;
@end

static NSStatusItem *resolveStatusItem(void) {
  NSButton *button = resolveStatusButton();
  if (!button) return nil;
  id candidates[] = {button.target, button.window, button.cell};
  for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
    id candidate = candidates[i];
    if (candidate && [candidate respondsToSelector:@selector(statusItem)]) {
      id item = [(id<MCPStatusItemHolder>)candidate statusItem];
      if ([item isKindOfClass:[NSStatusItem class]]) return (NSStatusItem *)item;
    }
  }
  return nil;
}

static NSColor *trayGreenColor(void) {
  return [NSColor colorWithSRGBRed:0.18 green:0.8 blue:0.35 alpha:1];
}

static NSImage *trayDotImage(NSColor *color, BOOL hollow, BOOL isTemplate) {
  NSImage *img = [NSImage imageWithSize:NSMakeSize(10, 10) flipped:NO drawingHandler:^BOOL(NSRect b) {
    [color set];
    if (hollow) {
      NSBezierPath *ring = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(b, 1.75, 1.75)];
      ring.lineWidth = 1.5;
      [ring stroke];
    } else {
      [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(b, 1.0, 1.0)] fill];
    }
    return YES;
  }];
  img.template = isTemplate;
  return img;
}

// Template image when stopped; non-template labelColor glyph + green dot when running.
MCP_EXPORT int mcp_tray_set_running(const char *path, double size, int running) {
  if (!path || !(size > 0)) return -1;
  __block int result = -3;
  mcpRunOnMain(^{
    NSString *nsPath = [NSString stringWithUTF8String:path];
    if (!nsPath) { result = -1; return; }
    if (![cachedGlyphPath isEqualToString:nsPath] || cachedGlyphSize != size || !cachedStoppedImage || !cachedRunningImage) {
      NSImage *glyph = [[NSImage alloc] initWithContentsOfFile:nsPath];
      if (!glyph) { result = -2; return; }
      NSSize extent = NSMakeSize(size, size);
      glyph.size = extent;
      NSImage *stopped = [glyph copy];
      stopped.size = extent;
      stopped.template = YES;
      NSImage *runningImage = [NSImage imageWithSize:extent flipped:NO drawingHandler:^BOOL(NSRect b) {
        [glyph drawInRect:b];
        [NSColor.labelColor set];
        NSRectFillUsingOperation(b, NSCompositingOperationSourceIn);
        CGFloat d = b.size.width * 0.32, gap = b.size.width * 0.06;
        NSRect dot = NSMakeRect(NSMaxX(b) - d, NSMinY(b), d, d);
        [[NSGraphicsContext currentContext] saveGraphicsState];
        [[NSGraphicsContext currentContext] setCompositingOperation:NSCompositingOperationClear];
        [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(dot, -gap, -gap)] fill];
        [[NSGraphicsContext currentContext] restoreGraphicsState];
        [trayGreenColor() setFill];
        [[NSBezierPath bezierPathWithOvalInRect:dot] fill];
        return YES;
      }];
      runningImage.template = NO;
      cachedGlyphPath = [nsPath copy]; cachedGlyphSize = size;
      cachedStoppedImage = stopped; cachedRunningImage = runningImage;
    }
    NSButton *button = resolveStatusButton();
    if (!button) return;
    button.image = running ? cachedRunningImage : cachedStoppedImage;
    result = 0;
  });
  return result;
}

// Replaces server-status prefix glyphs in the tray NSMenu with native status dot images.
MCP_EXPORT int mcp_tray_style_menu(void) {
  dispatch_async(dispatch_get_main_queue(), ^{
    NSMenu *menu = resolveStatusItem().menu;
    if (!menu) return;
    static NSImage *mountedDot = nil, *errorDot = nil, *inactiveDot = nil;
    if (!mountedDot) {
      mountedDot = trayDotImage(trayGreenColor(), NO, NO);
      errorDot = trayDotImage([NSColor colorWithSRGBRed:1.0 green:0.26 blue:0.27 alpha:1], NO, NO);
      inactiveDot = trayDotImage([NSColor colorWithWhite:0 alpha:0.55], YES, YES);
    }
    for (NSMenuItem *item in menu.itemArray) {
      NSString *title = item.title;
      NSImage *dot = nil;
      if ([title hasPrefix:@"\u25CF "]) dot = mountedDot;
      else if ([title hasPrefix:@"\u26A0 "]) dot = errorDot;
      else if ([title hasPrefix:@"\u25CB "]) dot = inactiveDot;
      if (dot) {
        item.title = [title substringFromIndex:2];
        item.image = dot;
      }
    }
  });
  return 0;
}

// --- Window ---
static __weak NSWindow *mcpTrackedWindow = nil;
static NSEvent *mcpLastLeftMouseDown = nil;

static void mcpInstallDragEventMonitorOnce(void) {
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp) handler:^NSEvent *(NSEvent *e) {
      mcpLastLeftMouseDown = (e.type == NSEventTypeLeftMouseDown && e.window && e.window == mcpTrackedWindow && e.clickCount == 1) ? e : nil;
      return e;
    }];
  });
}

static NSColor *mcpWindowBackgroundColor(void) {
  return [NSColor colorWithName:nil dynamicProvider:^NSColor *(NSAppearance *a) {
    NSAppearanceName m = [a bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
    return [m isEqualToString:NSAppearanceNameDarkAqua]
      ? [NSColor colorWithSRGBRed:0x1e / 255.0 green:0x20 / 255.0 blue:0x23 / 255.0 alpha:1.0]
      : [NSColor whiteColor];
  }];
}

static NSWindow *findWindowByPointer(void *pointer) {
  for (NSWindow *w in NSApp.windows) if ((__bridge void *)w == pointer) return w;
  return nil;
}

// Compares pointer against NSApp.windows without dereferencing it.
MCP_EXPORT int mcp_window_set_min_content_size(void *pointer, double width, double height) {
  if (!pointer || !(width > 0) || !(height > 0)) return -1;
  __block int result = -2;
  mcpRunOnMain(^{
    NSWindow *w = findWindowByPointer(pointer);
    if (!w) return;
    mcpTrackedWindow = w;
    mcpLastLeftMouseDown = nil;
    mcpInstallDragEventMonitorOnce();
    w.backgroundColor = mcpWindowBackgroundColor();
    w.contentMinSize = NSMakeSize(width, height);
    [w setFrameAutosaveName:@"MCPGatewayMainWindow"];
    NSSize c = [w contentRectForFrameRect:w.frame].size;
    if (c.width < width || c.height < height) [w setContentSize:NSMakeSize(MAX(c.width, width), MAX(c.height, height))];
    result = 0;
  });
  return result;
}

MCP_EXPORT int mcp_window_start_drag(void *pointer) {
  if (!pointer) return -1;
  dispatch_async(dispatch_get_main_queue(), ^{
    NSEvent *event = ([NSEvent pressedMouseButtons] & 1) ? mcpLastLeftMouseDown : nil;
    mcpLastLeftMouseDown = nil;
    if (!event || event.type != NSEventTypeLeftMouseDown) return;
    NSWindow *w = findWindowByPointer(pointer);
    if (w && event.window == w) [w performWindowDragWithEvent:event];
  });
  return 0;
}
