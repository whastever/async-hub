#import <AVFoundation/AVFoundation.h>
#import <AppKit/AppKit.h>
#import <Speech/Speech.h>
#include <node_api.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <vector>
#include <cmath>

/** 枚举具有输入通道的设备。显示名称重复时不任意选择，留给系统默认设备。 */
static NSDictionary<NSString *, NSNumber *> *Microphones(void) {
    NSMutableDictionary *inputs=[NSMutableDictionary dictionary];
    AudioObjectPropertyAddress address={kAudioHardwarePropertyDevices,kAudioObjectPropertyScopeGlobal,kAudioObjectPropertyElementMain};
    UInt32 size=0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject,&address,0,NULL,&size)!=0) return inputs;
    std::vector<AudioDeviceID> ids(size/sizeof(AudioDeviceID));
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject,&address,0,NULL,&size,ids.data())!=0) return inputs;
    for (AudioDeviceID device:ids) {
        AudioObjectPropertyAddress streams={kAudioDevicePropertyStreams,kAudioDevicePropertyScopeInput,kAudioObjectPropertyElementMain};
        UInt32 count=0;
        if (AudioObjectGetPropertyDataSize(device,&streams,0,NULL,&count)!=0 || !count) continue;
        AudioObjectPropertyAddress label={kAudioObjectPropertyName,kAudioObjectPropertyScopeGlobal,kAudioObjectPropertyElementMain};
        CFStringRef value=NULL;
        UInt32 bytes=sizeof(value);
        if (AudioObjectGetPropertyData(device,&label,0,NULL,&bytes,&value)!=0||!value) continue;
        NSString *name=CFBridgingRelease(value);
        inputs[name]=inputs[name]?@0:@(device);
    }
    return inputs;
}

/** 仅注册音频输出，界面只接收归一化峰值，不缓存样本。 */
API_AVAILABLE(macos(13.0))
@interface OrbitMeter : NSObject<SCStreamOutput,SCStreamDelegate>
@property(nonatomic,strong) SCStream *stream;
@property(atomic) double level;
@property(atomic) BOOL cancelled;
@end
@implementation OrbitMeter
/** 只处理单通道浮点音量样本，不写入磁盘或发送到页面。 */
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)data ofType:(SCStreamOutputType)type {
    if (self.cancelled||stream!=self.stream||type!=SCStreamOutputTypeAudio||!CMSampleBufferDataIsReady(data)) return;
    const AudioStreamBasicDescription *format=CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(data));
    if(!format||!(format->mFormatFlags&kAudioFormatFlagIsFloat)||format->mBitsPerChannel!=32)return;
    AudioBufferList buffers;
    CMBlockBufferRef block=NULL;
    if(CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(data,NULL,&buffers,sizeof(buffers),NULL,NULL,0,&block)!=noErr)return;
    double level=0;
    if(buffers.mNumberBuffers && buffers.mBuffers[0].mData){
        const float *floats=(const float *)buffers.mBuffers[0].mData;
        for(size_t i=0;i<buffers.mBuffers[0].mDataByteSize/sizeof(float);i++)level=fmax(level,fabs(floats[i]));
    }
    self.level=fmin(1,level);
    if(block)CFRelease(block);
}
/** 系统中止共享后向页面返回失败，停止继续读取。 */
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { self.level=-1;self.cancelled=YES; }
@end
static OrbitMeter *meter API_AVAILABLE(macos(13.0));
/** 窗口已停止或再次发起时不能复活旧的捕获。 */
static napi_value Wave(napi_env env,napi_callback_info info){
    size_t count=1; napi_value argv[1], result;
    char op[16]={};
    napi_get_cb_info(env,info,&count,argv,NULL,NULL);
    if(count)napi_get_value_string_utf8(env,argv[0],op,sizeof(op),NULL);
    double value=-1;
    if(@available(macOS 13.0,*)){
        if(strcmp(op,"read")){
            meter.cancelled=YES;
            [meter.stream stopCaptureWithCompletionHandler:nil];
            meter.stream=nil;
            meter=nil;
        }
        if(!strcmp(op,"start")){
            OrbitMeter *target=meter=[OrbitMeter new];target.level=-2;
            [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content,NSError *error){
                dispatch_async(dispatch_get_main_queue(),^{
                    if(target.cancelled)return;
                    if(!content.displays.firstObject||error){target.level=-1;return;}
                    SCContentFilter *filter=[[SCContentFilter alloc]initWithDisplay:content.displays.firstObject excludingWindows:@[]];
                    SCStreamConfiguration *config=[SCStreamConfiguration new];
                    config.capturesAudio=YES;config.channelCount=1;config.excludesCurrentProcessAudio=NO;
                    SCStream *s=[[SCStream alloc]initWithFilter:filter configuration:config delegate:target];
                    target.stream=s;
                    if(![s addStreamOutput:target type:SCStreamOutputTypeAudio sampleHandlerQueue:dispatch_get_main_queue() error:nil]){target.level=-1;return;}
                    [s startCaptureWithCompletionHandler:^(NSError *failure){
                        if(target.cancelled)[s stopCaptureWithCompletionHandler:nil];
                        else target.level=failure?-1:0;
                    }];
                });
            }];
        }
        if(meter)value=meter.cancelled?-1:meter.level;
    }
    napi_create_double(env,value,&result); return result;
}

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
- (void)start:(NSString *)language options:(NSDictionary *)options samples:(NSData *)samples;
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
- (void)start:(NSString *)language options:(NSDictionary *)options samples:(NSData *)samples {
    self.state = @"unavailable";
    self.recognizer = [[SFSpeechRecognizer alloc] initWithLocale:[NSLocale localeWithLocaleIdentifier:language]];
    if (!self.recognizer.supportsOnDeviceRecognition || !self.recognizer.available) return;
    self.request = [SFSpeechAudioBufferRecognitionRequest new];
    self.request.requiresOnDeviceRecognition = YES;
    self.request.shouldReportPartialResults = YES;
    self.request.contextualStrings = options[@"words"] ?: @[];
    self.state = @"device";
    SFSpeechAudioBufferRecognitionRequest *request = self.request;
    if (!samples) {
        self.audio = [AVAudioEngine new];
        AVAudioInputNode *input = self.audio.inputNode;
        if (@available(macOS 14.0,*)) {
            if([options[@"duck"] boolValue] && [input setVoiceProcessingEnabled:YES error:nil]) {
                input.voiceProcessingOtherAudioDuckingConfiguration={NO,AVAudioVoiceProcessingOtherAudioDuckingLevelMid};
            }
        }
        NSString *choice=options[@"device"];
        AudioDeviceID device=choice.length?[Microphones()[choice] unsignedIntValue]:0;
        if (device && input.audioUnit && AudioUnitSetProperty(input.audioUnit,kAudioOutputUnitProperty_CurrentDevice,kAudioUnitScope_Global,0,&device,sizeof(device))!=noErr) return;
        AVAudioFormat *format = [input outputFormatForBus:0];
        if (!format || !format.channelCount || !format.sampleRate) return;
        [input installTapOnBus:0 bufferSize:1024 format:format block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
            [request appendAudioPCMBuffer:buffer];
        }];
        self.tapped = YES;
    }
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
    if(samples){
        AVAudioFormat *format=[[AVAudioFormat alloc]initStandardFormatWithSampleRate:16000 channels:1];
        AVAudioFrameCount size=(AVAudioFrameCount)(samples.length/sizeof(float));
        AVAudioPCMBuffer *buffer=[[AVAudioPCMBuffer alloc]initWithPCMFormat:format frameCapacity:size];
        if(!self.task||!buffer.floatChannelData){[self cancel];self.state=@"unavailable";return;}
        buffer.frameLength=size;
        memcpy(buffer.floatChannelData[0],samples.bytes,size*sizeof(float));
        [request appendAudioPCMBuffer:buffer];[request endAudio];self.state=@"finishing";return;
    }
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
/** 从有界的主进程选项中读取设备名及词语。 */
static NSDictionary *Options(napi_env env,napi_value input){
    size_t size=0;
    if(napi_get_value_string_utf8(env,input,NULL,0,&size)!=napi_ok||size>160000)return @{};
    std::vector<char> bytes(size+1);
    napi_get_value_string_utf8(env,input,bytes.data(),bytes.size(),NULL);
    return [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes.data() length:size] options:0 error:nil]?:@{};
}
/** 读取手选音频的内存副本，绝不回退到话筒输入。 */
static napi_value File(napi_env env,napi_callback_info info){
    size_t count=3; napi_value argv[3],result;
    napi_get_cb_info(env,info,&count,argv,NULL,NULL);napi_get_undefined(env,&result);
    void *data=nullptr;size_t length=0;
    if(count<3||napi_get_buffer_info(env,argv[2],&data,&length)!=napi_ok||!length||length>16000*55*4||length%4)return result;
    char language[20]={};napi_get_value_string_utf8(env,argv[0],language,sizeof(language),NULL);
    if(![Permission() isEqual:@"ready"])return result;
    @try{
        [current cancel];current=[OrbitDictation new];
        [current start:[NSString stringWithUTF8String:language] options:Options(env,argv[1]) samples:[NSData dataWithBytes:data length:length]];
    }@catch(NSException *e){[current cancel];current=nil;}
    return result;
}
/** 仅在已有输入权限时检查固定的左右修饰键对，不安装事件监听器。 */
static napi_value Pair(napi_env env,napi_callback_info info){
    size_t count=1;napi_value argv[1],result;
    napi_get_cb_info(env,info,&count,argv,NULL,NULL);
    char value[40]={};if(count)napi_get_value_string_utf8(env,argv[0],value,sizeof(value),NULL);
    bool allowed=CGPreflightListenEventAccess();
    if(!strcmp(value,"status")){napi_get_boolean(env,allowed,&result);return result;}
    int key=!strcmp(value,"左右 Shift")?56:!strcmp(value,"左右 Command")?55:!strcmp(value,"左右 Option")?58:-1;
    if(!allowed||key<0){napi_get_undefined(env,&result);return result;}
    bool both=CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState,key)&&CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState,key==55?54:key==58?61:60);
    napi_get_boolean(env,both,&result);return result;
}
/** 只列出已授权且名称唯一的输入设备，不向页面暴露硬件标识。 */
static napi_value Inputs(napi_env env,napi_callback_info info){
    napi_value result;
    napi_create_array(env,&result);
    if([Permission() isEqual:@"ready"]){
        NSDictionary *map=Microphones();uint32_t i=0;
        for(NSString *name in map)if([map[name] unsignedIntValue]){
            napi_value text;
            napi_create_string_utf8(env,name.UTF8String,NAPI_AUTO_LENGTH,&text);
            napi_set_element(env,result,i++,text);
        }
    }
    return result;
}
/** 仅在单次授权后响应已登记的快捷键。不遍历进程、窗口、输入框或屏幕内容。 */
static napi_value Frontmost(napi_env env,napi_callback_info info){
    @autoreleasepool {
        napi_value result;
        napi_get_undefined(env,&result);
        NSRunningApplication *app=NSWorkspace.sharedWorkspace.frontmostApplication;
        if(!app||app.processIdentifier==NSRunningApplication.currentApplication.processIdentifier||
            !app.bundleIdentifier.length||!app.localizedName.length)return result;
        napi_create_object(env,&result);
        Field(env,result,"name",app.localizedName);
        Field(env,result,"bundle",app.bundleIdentifier);
        return result;
    }
}
/** 仅桌面主进程加载。读取状态不触发授权，停止后保留最后一段文本供用户编辑。 */
static napi_value Run(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 3;
        napi_value args[3], result;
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
                [current start:[NSString stringWithUTF8String:language] options:count>=3?Options(env,args[2]):@{} samples:nil];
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
    napi_create_function(env,"file",NAPI_AUTO_LENGTH,File,nullptr,&run);napi_set_named_property(env,exports,"file",run);
    napi_create_function(env,"frontmost",NAPI_AUTO_LENGTH,Frontmost,nullptr,&run);napi_set_named_property(env,exports,"frontmost",run);
    napi_create_function(env,"inputs",NAPI_AUTO_LENGTH,Inputs,nullptr,&run);napi_set_named_property(env,exports,"inputs",run);
    napi_create_function(env,"pair",NAPI_AUTO_LENGTH,Pair,nullptr,&run);napi_set_named_property(env,exports,"pair",run);
    napi_create_function(env,"wave",NAPI_AUTO_LENGTH,Wave,nullptr,&run);napi_set_named_property(env,exports,"wave",run);
    return exports;
}
NAPI_MODULE(dictation, Initialize)
