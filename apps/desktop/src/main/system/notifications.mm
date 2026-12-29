#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

// 系统通知权限属于应用本身。查询在 Electron 主进程内完成，无需额外进程或读取系统数据库。
struct Query {
    napi_async_work work;
    napi_deferred promise;
    NSInteger status = -1;
};

/** 后台查询权限，既不触发授权弹窗，也不阻塞 Electron 消息循环。 */
static void Inspect(napi_env env, void *payload) {
    Query *query = static_cast<Query *>(payload);
    @autoreleasepool {
        @try {
            dispatch_semaphore_t ready = dispatch_semaphore_create(0);
            // 超时之后回调也只能访问由 block 持有的变量，不能再访问已释放的 Query。
            __block NSInteger status = -1;
            [[UNUserNotificationCenter currentNotificationCenter]
                getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
                    status = settings.authorizationStatus;
                    dispatch_semaphore_signal(ready);
                }];
            if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC)) == 0)
                query->status = status;
        } @catch (NSException *exception) {
            query->status = -1;
        }
    }
}

/** 将系统枚举映射为应用只读状态；未知值不能当作已授权。 */
static void Finish(napi_env env, napi_status operation, void *payload) {
    Query *query = static_cast<Query *>(payload);
    const char *state = "未知";
    if (operation == napi_ok) {
        switch (query->status) {
            case UNAuthorizationStatusNotDetermined: state = "尚未询问"; break;
            case UNAuthorizationStatusDenied: state = "已拒绝"; break;
            case UNAuthorizationStatusAuthorized: state = "已允许"; break;
            case UNAuthorizationStatusProvisional: state = "静默允许"; break;
            default: break;
        }
    }
    napi_value result;
    napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &result);
    napi_resolve_deferred(env, query->promise, result);
    napi_delete_async_work(env, query->work);
    delete query;
}

/** 排队异步读取，返回仅含状态字符串的 Promise。 */
static napi_value Read(napi_env env, napi_callback_info info) {
    Query *query = new Query{};
    napi_value result, name;
    napi_create_promise(env, &query->promise, &result);
    napi_create_string_utf8(env, "notificationSettings", NAPI_AUTO_LENGTH, &name);
    if (napi_create_async_work(env, nullptr, name, Inspect, Finish, query, &query->work) != napi_ok ||
        napi_queue_async_work(env, query->work) != napi_ok) {
        if (query->work) napi_delete_async_work(env, query->work);
        napi_value unknown;
        napi_create_string_utf8(env, "未知", NAPI_AUTO_LENGTH, &unknown);
        napi_resolve_deferred(env, query->promise, unknown);
        delete query;
    }
    return result;
}

/** 原生模块仅向主进程导出查询方法。 */
static napi_value Initialize(napi_env env, napi_value exports) {
    napi_value read;
    napi_create_function(env, "read", NAPI_AUTO_LENGTH, Read, nullptr, &read);
    napi_set_named_property(env, exports, "read", read);
    return exports;
}
NAPI_MODULE(notifications, Initialize)
