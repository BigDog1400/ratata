#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTViewManager.h>

#ifdef RCT_NEW_ARCH_ENABLED
#include <memory>
#import <ReactCommon/RCTTurboModule.h>
#if __has_include(<RatataReplaySpec/RatataReplaySpec.h>)
#import <RatataReplaySpec/RatataReplaySpec.h>
#define RATATA_HAS_CODEGEN_SPEC 1
#elif __has_include("RatataReplaySpec.h")
#import "RatataReplaySpec.h"
#define RATATA_HAS_CODEGEN_SPEC 1
#else
#define RATATA_HAS_CODEGEN_SPEC 0
#endif
#endif

@interface RCT_EXTERN_REMAP_MODULE(RatataReplay, RatataReplayModule, RCTEventEmitter)

RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(isAvailable)

RCT_EXTERN_METHOD(getStatus:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(startCapture:(NSDictionary *)config
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stopCapture:(BOOL)isFinal
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(pauseCapture:(NSString *)reason
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(resumeCapture:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setSessionContext:(NSDictionary *)ctx
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setMaskRules:(NSDictionary *)rules
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(flushChunks:(BOOL)isFinal
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(drainSpool:(double)maxChunks
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(ackSpoolChunk:(NSString *)chunkId
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(recordNavigation:(NSString *)route
                  prevRoute:(NSString *)prevRoute
                  navType:(NSString *)navType)

RCT_EXTERN_METHOD(recordCustomMarker:(NSString *)eventUuid
                  eventName:(NSString *)eventName)

RCT_EXTERN_METHOD(addListener:(NSString *)eventName)
RCT_EXTERN_METHOD(removeListeners:(double)count)

@end

#ifdef RCT_NEW_ARCH_ENABLED
#if RATATA_HAS_CODEGEN_SPEC
@interface RatataReplayModule (RatataTurboModule) <NativeRatataReplaySpec>
@end

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wprotocol"
@implementation RatataReplayModule (RatataTurboModule)
- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params
{
  return std::make_shared<facebook::react::NativeRatataReplaySpecJSI>(params);
}
@end
#pragma clang diagnostic pop
#else
@interface RatataReplayModule (RatataTurboModule) <RCTTurboModule>
@end

@implementation RatataReplayModule (RatataTurboModule)
@end
#endif
#endif

@interface RCT_EXTERN_MODULE(RatataMaskViewManager, RCTViewManager)

RCT_EXPORT_VIEW_PROPERTY(maskReason, NSString)
RCT_EXPORT_VIEW_PROPERTY(unmask, BOOL)

@end
