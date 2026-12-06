#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* Electron presents macOS's content-sharing picker in this process but tells the
 * page only an opaque source id. Observing the same shared picker is the only way
 * to learn what the user chose. The filter must be read during the callback:
 * nothing else keeps it alive once Electron's stream has copied it. */

static NSDictionary *selection;
static id globalClickMonitor;
static id localClickMonitor;
static NSMutableArray<NSDictionary *> *pendingClicks;
static dispatch_queue_t clickWorkQueue;

static const NSUInteger kMaxPendingClicks = 256;

static dispatch_queue_t get_click_queue(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        clickWorkQueue = dispatch_queue_create("t3.screen-recording.clicks", DISPATCH_QUEUE_SERIAL);
        pendingClicks = [NSMutableArray new];
    });
    return clickWorkQueue;
}

static NSDictionary *rect_dict(CGRect rect) {
    if (rect.size.width <= 0 || rect.size.height <= 0) return nil;
    return @{
        @"x" : @(rect.origin.x),
        @"y" : @(rect.origin.y),
        @"width" : @(rect.size.width),
        @"height" : @(rect.size.height),
    };
}

static NSString *truncate_string(NSString *value, NSUInteger maxLength) {
    if (![value isKindOfClass:[NSString class]]) return nil;
    NSString *trimmed = [value stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) return nil;
    if (trimmed.length <= maxLength) return trimmed;
    return [trimmed substringToIndex:maxLength];
}

static NSString *copy_ax_string(AXUIElementRef element, CFStringRef attribute, NSUInteger maxLength) {
    CFTypeRef raw = NULL;
    if (AXUIElementCopyAttributeValue(element, attribute, &raw) != kAXErrorSuccess || raw == NULL) {
        return nil;
    }
    NSString *result = nil;
    if (CFGetTypeID(raw) == CFStringGetTypeID()) {
        result = truncate_string((__bridge NSString *)raw, maxLength);
    }
    CFRelease(raw);
    return result;
}

/* Reads only role, label (title/description/help), and owning app name.
 * Never reads AXValue so typed input and password fields are never captured. */
static NSDictionary *read_element_at(CGFloat cgX, CGFloat cgY) {
    if (!AXIsProcessTrusted()) return nil;
    AXUIElementRef systemWide = AXUIElementCreateSystemWide();
    if (systemWide == NULL) return nil;
    AXUIElementSetMessagingTimeout(systemWide, 0.12f);
    AXUIElementRef element = NULL;
    AXError err = AXUIElementCopyElementAtPosition(systemWide, (float)cgX, (float)cgY, &element);
    CFRelease(systemWide);
    if (err != kAXErrorSuccess || element == NULL) return nil;
    AXUIElementSetMessagingTimeout(element, 0.12f);

    NSString *role = copy_ax_string(element, kAXRoleAttribute, 100);
    NSString *label = copy_ax_string(element, kAXTitleAttribute, 200);
    if (label == nil) label = copy_ax_string(element, kAXDescriptionAttribute, 200);
    if (label == nil) label = copy_ax_string(element, kAXHelpAttribute, 200);

    pid_t pid = 0;
    NSString *appName = nil;
    if (AXUIElementGetPid(element, &pid) == kAXErrorSuccess && pid > 0) {
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        appName = truncate_string(app.localizedName, 120);
    }
    CFRelease(element);

    if (role == nil) return nil;
    NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithObject:role forKey:@"role"];
    if (label != nil) dict[@"label"] = label;
    if (appName != nil) dict[@"app"] = appName;
    return dict;
}

static NSDictionary *window_under_point(CGFloat cgX, CGFloat cgY) {
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID);
    if (list == NULL) return nil;
    NSDictionary *found = nil;
    NSArray *windows = (__bridge NSArray *)list;
    for (NSDictionary *entry in windows) {
        NSNumber *layer = entry[(NSString *)kCGWindowLayer];
        if (layer == nil || layer.integerValue != 0) continue;
        NSDictionary *boundsDict = entry[(NSString *)kCGWindowBounds];
        if (boundsDict == nil) continue;
        CGRect rect = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) {
            continue;
        }
        if (CGRectContainsPoint(rect, CGPointMake(cgX, cgY))) {
            NSDictionary *bounds = rect_dict(rect);
            NSNumber *pid = entry[(NSString *)kCGWindowOwnerPID];
            NSNumber *windowId = entry[(NSString *)kCGWindowNumber];
            if (bounds != nil && pid != nil) {
                NSMutableDictionary *info = [NSMutableDictionary dictionaryWithDictionary:@{
                    @"pid" : pid,
                    @"bounds" : bounds,
                }];
                if (windowId != nil) info[@"windowId"] = windowId;
                found = info;
                break;
            }
        }
    }
    CFRelease(list);
    return found;
}

static CGPoint current_cg_mouse_location(void) {
    NSPoint appKitPoint = NSEvent.mouseLocation;
    CGFloat primaryHeight = CGDisplayBounds(CGMainDisplayID()).size.height;
    return CGPointMake(appKitPoint.x, primaryHeight - appKitPoint.y);
}

static NSString *button_name_for_event(NSEvent *event) {
    switch (event.type) {
    case NSEventTypeLeftMouseDown:
        return @"left";
    case NSEventTypeRightMouseDown:
        return @"right";
    default:
        return @"other";
    }
}

static void record_mouse_down(NSEvent *event) {
    CGPoint pt = current_cg_mouse_location();
    NSString *button = button_name_for_event(event);
    long long capturedAtMs = (long long)([[NSDate date] timeIntervalSince1970] * 1000.0);
    dispatch_async(get_click_queue(), ^{
        NSDictionary *clickedWindow = window_under_point(pt.x, pt.y);
        NSDictionary *element = read_element_at(pt.x, pt.y);
        NSMutableDictionary *record = [NSMutableDictionary dictionaryWithDictionary:@{
            @"capturedAtMs" : @(capturedAtMs),
            @"screenX" : @(pt.x),
            @"screenY" : @(pt.y),
            @"button" : button,
        }];
        if (clickedWindow != nil) record[@"clickedWindow"] = clickedWindow;
        if (element != nil) record[@"element"] = element;
        @synchronized(pendingClicks) {
            if (pendingClicks.count >= kMaxPendingClicks) {
                [pendingClicks removeObjectAtIndex:0];
            }
            [pendingClicks addObject:record];
        }
    });
}

API_AVAILABLE(macos(14.0))
static NSDictionary *describe_filter(SCContentFilter *filter) {
    if (filter.style == SCShareableContentStyleDisplay) {
        NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
            @"kind" : @"screen",
            @"name" : NSNull.null,
        }];
        if (@available(macOS 15.2, *)) {
            SCDisplay *display = filter.includedDisplays.firstObject;
            if (display != nil) {
                dict[@"displayId"] = @(display.displayID);
                NSDictionary *bounds = rect_dict(CGDisplayBounds(display.displayID));
                if (bounds != nil) dict[@"bounds"] = bounds;
            }
        }
        return dict;
    }
    if (filter.style == SCShareableContentStyleApplication) {
        NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
            @"kind" : @"app",
            @"name" : NSNull.null,
        }];
        if (@available(macOS 15.2, *)) {
            SCRunningApplication *app = filter.includedApplications.firstObject;
            if (app != nil) {
                if (app.applicationName.length > 0) dict[@"name"] = app.applicationName;
                if (app.processID > 0) dict[@"appPid"] = @(app.processID);
            }
        }
        return dict;
    }
    if (filter.style == SCShareableContentStyleWindow) {
        NSMutableDictionary *dict = [NSMutableDictionary dictionaryWithDictionary:@{
            @"kind" : @"window",
            @"name" : NSNull.null,
        }];
        if (@available(macOS 15.2, *)) {
            SCWindow *window = filter.includedWindows.firstObject;
            if (window != nil) {
                NSString *name = window.owningApplication.applicationName;
                if (name.length > 0) dict[@"name"] = name;
                dict[@"windowId"] = @(window.windowID);
                if (window.owningApplication.processID > 0) {
                    dict[@"appPid"] = @(window.owningApplication.processID);
                }
                NSDictionary *bounds = rect_dict(window.frame);
                if (bounds != nil) dict[@"bounds"] = bounds;
            }
        }
        return dict;
    }
    return nil;
}

API_AVAILABLE(macos(14.0))
@interface T3ScreenPickerObserver : NSObject <SCContentSharingPickerObserver>
@end

@implementation T3ScreenPickerObserver
- (void)contentSharingPicker:(SCContentSharingPicker *)picker
         didUpdateWithFilter:(SCContentFilter *)filter
                   forStream:(SCStream *)stream {
    (void)picker;
    /* A filter for a running stream edits an earlier capture, not the one being picked. */
    if (stream != nil) return;
    NSDictionary *picked = describe_filter(filter);
    @synchronized([T3ScreenPickerObserver class]) {
        selection = picked;
    }
}
- (void)contentSharingPicker:(SCContentSharingPicker *)picker didCancelForStream:(SCStream *)stream {
    (void)picker;
    (void)stream;
}
- (void)contentSharingPickerStartDidFailWithError:(NSError *)error {
    (void)error;
}
@end

static const char *copy_json_string(id object, char **slot) {
    free(*slot);
    *slot = NULL;
    NSData *data = object ? [NSJSONSerialization dataWithJSONObject:object options:0 error:nil] : nil;
    *slot = strndup(data ? data.bytes : "", data.length);
    return *slot;
}

/* Readies the picker for the next getDisplayMedia() and forgets the last pick. Electron
 * sets the picker's stream limit before activating it, and ScreenCaptureKit only
 * forwards a limit changed while the picker is active. Once the first recording ends,
 * macOS keeps the limit of 0 Electron set then, and withholds every later pick until
 * the request times out. Activating the picker and lifting the limit first lets
 * Electron's own update reach macOS. */
__attribute__((visibility("default"))) void t3_screen_picker_prepare(void) {
    if (@available(macOS 14.0, *)) {
        static T3ScreenPickerObserver *observer;
        SCContentSharingPicker *picker = SCContentSharingPicker.sharedPicker;
        if (observer == nil) {
            observer = [T3ScreenPickerObserver new];
            [picker addObserver:observer];
        }
        @synchronized([T3ScreenPickerObserver class]) {
            selection = nil;
        }
        picker.active = YES;
        picker.maximumStreamCount = nil;
    }
}

/* The last pick since t3_screen_picker_prepare as JSON, or "" when there is none. The
 * string stays valid until the next call. */
__attribute__((visibility("default"))) const char *t3_screen_picker_selection(void) {
    static char *json;
    NSDictionary *picked = nil;
    if (@available(macOS 14.0, *)) {
        @synchronized([T3ScreenPickerObserver class]) {
            picked = selection;
        }
    }
    return copy_json_string(picked, &json);
}

__attribute__((visibility("default"))) int t3_screen_picker_accessibility_trusted(void) {
    return AXIsProcessTrusted() ? 1 : 0;
}

__attribute__((visibility("default"))) int t3_screen_picker_start_clicks(void) {
    (void)get_click_queue();
    BOOL wasRunning = (globalClickMonitor != nil || localClickMonitor != nil);
    if (!wasRunning) {
        @synchronized(pendingClicks) {
            [pendingClicks removeAllObjects];
        }
    }
    NSEventMask mask =
        NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskOtherMouseDown;
    if (globalClickMonitor == nil) {
        globalClickMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask
                                                                    handler:^(NSEvent *event) {
                                                                        record_mouse_down(event);
                                                                    }];
    }
    if (localClickMonitor == nil) {
        localClickMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask
                                                                  handler:^NSEvent *(NSEvent *event) {
                                                                      record_mouse_down(event);
                                                                      return event;
                                                                  }];
    }
    return (globalClickMonitor != nil || localClickMonitor != nil) ? 1 : 0;
}

__attribute__((visibility("default"))) void t3_screen_picker_stop_clicks(void) {
    if (globalClickMonitor != nil) {
        [NSEvent removeMonitor:globalClickMonitor];
        globalClickMonitor = nil;
    }
    if (localClickMonitor != nil) {
        [NSEvent removeMonitor:localClickMonitor];
        localClickMonitor = nil;
    }
    /* Flush any in-flight AX lookup before the final drain. */
    dispatch_sync(get_click_queue(), ^{});
}

__attribute__((visibility("default"))) const char *t3_screen_picker_drain_clicks(void) {
    static char *json;
    (void)get_click_queue();
    NSArray *drained = nil;
    @synchronized(pendingClicks) {
        if (pendingClicks.count > 0) {
            drained = [pendingClicks copy];
            [pendingClicks removeAllObjects];
        }
    }
    return copy_json_string(drained ? drained : @[], &json);
}

__attribute__((visibility("default"))) const char *t3_screen_picker_cursor_sample(void) {
    static char *json;
    CGPoint pt = current_cg_mouse_location();
    long long capturedAtMs = (long long)([[NSDate date] timeIntervalSince1970] * 1000.0);
    NSDictionary *clickedWindow = window_under_point(pt.x, pt.y);
    NSDictionary *element = read_element_at(pt.x, pt.y);
    NSMutableDictionary *sample = [NSMutableDictionary dictionaryWithDictionary:@{
        @"capturedAtMs" : @(capturedAtMs),
        @"screenX" : @(pt.x),
        @"screenY" : @(pt.y),
        @"accessibilityTrusted" : @(AXIsProcessTrusted() ? YES : NO),
    }];
    if (clickedWindow != nil) sample[@"clickedWindow"] = clickedWindow;
    if (element != nil) sample[@"element"] = element;
    return copy_json_string(sample, &json);
}

__attribute__((visibility("default"))) const char *t3_screen_picker_window_bounds(int windowId) {
    static char *json;
    if (windowId <= 0) return copy_json_string(nil, &json);
    CFArrayRef list = CGWindowListCopyWindowInfo(
        kCGWindowListOptionIncludingWindow,
        (CGWindowID)windowId);
    if (list == NULL) return copy_json_string(nil, &json);
    NSDictionary *bounds = nil;
    NSArray *windows = (__bridge NSArray *)list;
    NSDictionary *entry = windows.firstObject;
    NSDictionary *boundsDict = entry[(NSString *)kCGWindowBounds];
    if (boundsDict != nil) {
        CGRect rect = CGRectZero;
        if (CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &rect)) {
            bounds = rect_dict(rect);
        }
    }
    CFRelease(list);
    return copy_json_string(bounds, &json);
}
