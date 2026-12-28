#import <AVFoundation/AVFoundation.h>
#import <Speech/Speech.h>
#include <node_api.h>

// 识别会话只在桌面主线程持有。音频回调只把帧交给当前离线请求，不访问 Node 或写入磁盘。
@interface OrbitDictation : NSObject
@property(nonatomic, strong) SFSpeechRecognizer *recognizer;
@property(nonatomic, strong) SFSpeechAudioBufferRecognitionRequest *request;
@property(nonatomic, strong) SFSpeechRecognitionTask *task;
@property(nonatomic, strong) AVAudioEngine *audio;
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *text;
@property(nonatomic) BOOL tapped;
- (void)stopAudio;
- (void)cancel;
- (void)start:(NSString *)language;
@end

@implementation OrbitDictation
/** 只拆除本轮安装的输入回调，重复取消时不会再次移除。 */
- (void)stopAudio {
    if (self.tapped) {
        self.tapped = NO;
        [self.audio stop];
        [self.audio.inputNode removeTapOnBus:0];
        [self.request endAudio];
    }
    self.audio = nil;
}
/** 中断、失焦和退出统一丢弃转写文字与系统任务。 */
- (void)cancel {
    [self stopAudio];
    [self.task cancel];
    self.task = nil;
    self.request = nil;
    self.recognizer = nil;
    self.text = @"";
    self.state = @"idle";
}
/** 设备和语言均支持本机识别时才打开输入。禁止将音频回退到网络服务。 */
- (void)start:(NSString *)language {
    self.state = @"unavailable";
    self.recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:language]];
    if (!self.recognizer.supportsOnDeviceRecognition || !self.recognizer.available) return;
    self.request = [SFSpeechAudioBufferRecognitionRequest new];
    self.request.requiresOnDeviceRecognition = YES;
    self.request.shouldReportPartialResults = YES;
    self.state = @"device";
    self.audio = [AVAudioEngine new];
    AVAudioInputNode *input = self.audio.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!format || !format.channelCount || !format.sampleRate) return;
    SFSpeechAudioBufferRecognitionRequest *request = self.request;
    [input installTapOnBus:0 bufferSize:1024 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
        [request appendAudioPCMBuffer:buffer];
    }];
    self.tapped = YES;
    self.state = @"listening";
    __weak OrbitDictation *weak = self;
    self.task = [self.recognizer recognitionTaskWithRequest:request resultHandler:^(SFSpeechRecognitionResult *result, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{
            // 迟到回调不能触碰下一轮听写。系统错误只映射到固定状态。
            OrbitDictation *item = weak;
            if (!item || item.request != request ||
                !([item.state isEqual:@"listening"] || [item.state isEqual:@"finishing"])) return;
            if (result.bestTranscription.formattedString.length)
                item.text = result.bestTranscription.formattedString;
            if (result.isFinal || error) {
                [item stopAudio];
                item.state = item.text.length ? @"done" : @"empty";
            }
        });
    }];
    [self.audio prepare];
    if (!self.task || ![self.audio startAndReturnError:nil]) {
        [self cancel];
        self.state = @"device";
    }
}
@end

static OrbitDictation *current;
static BOOL asking = NO;

/** 缺少用途声明的开发宿主不能申请语音权限，否则系统会直接结束进程。 */
static NSString *Permission(void) {
    NSBundle *bundle = NSBundle.mainBundle;
    if (![bundle objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"] ||
        ![bundle objectForInfoDictionaryKey:@"NSSpeechRecognitionUsageDescription"]) return @"runtime";
    if (asking) return @"asking";
    AVAuthorizationStatus audio = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
    SFSpeechRecognizerAuthorizationStatus speech = SFSpeechRecognizer.authorizationStatus;
    if (audio == AVAuthorizationStatusDenied || audio == AVAuthorizationStatusRestricted ||
        speech == SFSpeechRecognizerAuthorizationStatusDenied || speech == SFSpeechRecognizerAuthorizationStatusRestricted)
        return @"denied";
    if (audio != AVAuthorizationStatusAuthorized || speech != SFSpeechRecognizerAuthorizationStatusAuthorized)
        return @"ask";
    return @"ready";
}

/** 只在设置里主动申请。授权结束不会自行开始录音。 */
static void Ask(void) {
    if (![Permission() isEqual:@"ask"]) return;
    asking = YES;
    [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus status) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (status == SFSpeechRecognizerAuthorizationStatusAuthorized &&
                [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio] == AVAuthorizationStatusNotDetermined) {
                [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
                    dispatch_async(dispatch_get_main_queue(), ^{ asking = NO; });
                }];
            } else asking = NO;
        });
    }];
}
/** 把状态和值复制到本次同步调用创建的 JavaScript 对象。 */
static void Field(napi_env env, napi_value result, const char *name, NSString *text) {
    napi_value value;
    napi_create_string_utf8(env, (text ?: @"").UTF8String, NAPI_AUTO_LENGTH, &value);
    napi_set_named_property(env, result, name, value);
}
/** 仅桌面主进程加载。读取状态不触发授权，停止后保留最后一段文本供用户编辑。 */
static napi_value Run(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 2;
        napi_value args[2], result;
        char method[32] = {}, language[20] = {};
        napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
        if (count > 0) napi_get_value_string_utf8(env, args[0], method, sizeof(method), nullptr);
        if (count > 1) napi_get_value_string_utf8(env, args[1], language, sizeof(language), nullptr);
        napi_create_object(env, &result);
        @try {
            if (!strcmp(method, "request")) Ask();
            if (!strcmp(method, "start") && [Permission() isEqual:@"ready"]) {
                [current cancel];
                current = [OrbitDictation new];
                [current start:[NSString stringWithUTF8String:language]];
            }
            if (!strcmp(method, "stop") && [current.state isEqual:@"listening"]) {
                current.state = @"finishing";
                [current stopAudio];
            }
            if (!strcmp(method, "cancel")) {
                [current cancel];
                current = nil;
            }
            Field(env, result, "permission", Permission());
            Field(env, result, "state", current.state ?: @"idle");
            Field(env, result, "text", current.text);
        } @catch (NSException *exception) {
            [current cancel];
            current = nil;
            Field(env, result, "permission", @"unavailable");
            Field(env, result, "state", @"device");
            Field(env, result, "text", @"");
        }
        return result;
    }
}
/** 只向主进程导出本机识别操作。 */
static napi_value Initialize(napi_env env, napi_value exports) {
    napi_value run;
    napi_create_function(env, "run", NAPI_AUTO_LENGTH, Run, nullptr, &run);
    napi_set_named_property(env, exports, "run", run);
    return exports;
}
NAPI_MODULE(dictation, Initialize)
