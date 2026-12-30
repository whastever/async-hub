// 只有独立开发构建定义此值。普通开发、安装包和直接加载源码的测试保持原身份。
declare const __ORBIT_ISOLATED__: boolean;
export const isolatedDevelopment = typeof __ORBIT_ISOLATED__ !== "undefined" && __ORBIT_ISOLATED__;
export const developmentName = "Orbit Dev";
export const developmentId = "com.asynchub.desktop.development";
// 开发库检查失败时由主进程提示保留现场，不按偶发崩溃反复打开。
export const developmentProfileExit = 83;
