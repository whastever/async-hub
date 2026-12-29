// 只翻译 Orbit 固定界面文本，禁止把会话、任务名或外部内容作为翻译输入。
// 每行按 localeTags 的顺序排列，与设置存储的原始选项值相互独立。
const localeTags = ["zh-CN", "zh-TW", "en", "ja", "ko", "de", "es", "fr", "it", "pt", "ru"];
const names = [
  "简体中文",
  "繁體中文",
  "English",
  "日本語",
  "한국어",
  "Deutsch",
  "Español",
  "Français",
  "Italiano",
  "Português",
  "Русский",
];
const messages = new Map(
  `工作台|工作台|Dashboard|ホーム|대시보드|Übersicht|Inicio|Accueil|Home|Início|Обзор
任务管理|任務管理|Tasks|タスク|작업|Aufgaben|Tareas|Tâches|Attività|Tarefas|Задачи
执行记录|執行記錄|History|実行履歴|실행 기록|Verlauf|Historial|Historique|Cronologia|Histórico|История
对话|對話|Chats|チャット|채팅|Chats|Chats|Discussions|Chat|Conversas|Чаты
设置|設定|Settings|設定|설정|Einstellungen|Ajustes|Paramètres|Impostazioni|Configurações|Настройки
构建任务|建置任務|Builds|ビルド|빌드|Builds|Compilaciones|Compilations|Build|Compilações|Сборки
构建历史|建置記錄|Build history|ビルド履歴|빌드 기록|Buildverlauf|Historial de compilación|Historique des builds|Cronologia build|Histórico de builds|История сборок
需求工作区|需求工作區|Requirements|要件|요구사항|Anforderungen|Requisitos|Exigences|Requisiti|Requisitos|Требования
个人待办|個人待辦|My tasks|自分のタスク|내 작업|Meine Aufgaben|Mis tareas|Mes tâches|Le mie attività|Minhas tarefas|Мои задачи
多仓库|多儲存庫|Repositories|リポジトリ|저장소|Repositorys|Repositorios|Dépôts|Repository|Repositórios|Репозитории
研发助手|研發助手|Dev assistant|開発アシスタント|개발 도우미|Entwicklungshilfe|Asistente de desarrollo|Assistant de développement|Assistente sviluppo|Assistente de desenvolvimento|Помощник разработчика
自动化|自動化|Automation|自動化|자동화|Automatisierung|Automatización|Automatisation|Automazione|Automação|Автоматизация
任务编排|任務編排|Workflows|ワークフロー|워크플로|Abläufe|Flujos|Flux de travail|Flussi|Fluxos|Сценарии
智能体管理|代理程式管理|Agents|エージェント|에이전트|Agenten|Agentes|Agents|Agenti|Agentes|Агенты
运行与验收|執行與驗收|Runs and review|実行と確認|실행 및 검토|Ausführung und Prüfung|Ejecución y revisión|Exécution et révision|Esecuzione e verifica|Execução e revisão|Запуски и проверка
子流程库|子流程庫|Subflows|サブフロー|하위 흐름|Teilabläufe|Subflujos|Sous-flux|Sottoflussi|Subfluxos|Подпроцессы
技能管理|技能管理|Skills|スキル|기술|Skills|Habilidades|Compétences|Competenze|Habilidades|Навыки
需求画布|需求畫布|Canvas|キャンバス|캔버스|Leinwand|Lienzo|Canevas|Tela|Tela|Холст
研发工作区|研發工作區|Development|開発|개발|Entwicklung|Desarrollo|Développement|Sviluppo|Desenvolvimento|Разработка
智能体编排|代理程式編排|Agent workflows|エージェントフロー|에이전트 흐름|Agentenabläufe|Flujos de agentes|Flux d’agents|Flussi degli agenti|Fluxos de agentes|Сценарии агентов
构建管理|建置管理|Build manager|ビルド管理|빌드 관리|Buildverwaltung|Compilación|Gestion des builds|Gestione build|Gerenciar builds|Сборка
日常工作|日常工作|Daily work|日常業務|일상 업무|Tagesgeschäft|Trabajo diario|Quotidien|Lavoro quotidiano|Dia a dia|Ежедневно
研发与交付|研發與交付|Delivery|開発と配信|개발 및 배포|Bereitstellung|Entrega|Livraison|Consegna|Entrega|Выпуск
监控与自动化|監控與自動化|Monitoring|監視と自動化|모니터링|Überwachung|Monitoreo|Surveillance|Monitoraggio|Monitoramento|Мониторинг
通用|一般|General|一般|일반|Allgemein|General|Général|Generali|Geral|Общие
外观|外觀|Appearance|外観|모양|Darstellung|Apariencia|Apparence|Aspetto|Aparência|Вид
通知|通知|Notifications|通知|알림|Benachrichtigungen|Notificaciones|Notifications|Notifiche|Notificações|Уведомления
个性化|個人化|Personalization|パーソナライズ|개인 설정|Personalisierung|Personalización|Personnalisation|Personalizzazione|Personalização|Персонализация
代码审查|程式碼審查|Code review|コードレビュー|코드 리뷰|Codeprüfung|Revisión de código|Revue de code|Revisione codice|Revisão de código|Проверка кода
迷你界面|迷你介面|Mini window|ミニウィンドウ|미니 창|Minifenster|Miniventana|Mini-fenêtre|Mini finestra|Minijanela|Мини-окно
钩子|掛鉤|Hooks|フック|후크|Hooks|Hooks|Hooks|Hook|Hooks|Хуки
键盘快捷键|鍵盤快速鍵|Shortcuts|ショートカット|단축키|Tastenkürzel|Atajos|Raccourcis|Scorciatoie|Atalhos|Сочетания клавиш
当前配置|目前設定|Configuration|現在の構成|현재 구성|Konfiguration|Configuración|Configuration|Configurazione|Configuração|Конфигурация
模型能力|模型能力|Model capabilities|モデル機能|모델 기능|Modellfunktionen|Capacidades|Capacités|Funzioni modello|Recursos do modelo|Возможности моделей
模型与集成|模型與整合|Models|モデル|모델|Modelle|Modelos|Modèles|Modelli|Modelos|Модели
已归档的聊天|已封存的聊天|Archived chats|アーカイブ|보관된 채팅|Archivierte Chats|Chats archivados|Archives|Chat archiviate|Conversas arquivadas|Архив чатов
数据管理|資料管理|Data controls|データ管理|데이터 관리|Datenverwaltung|Gestión de datos|Gestion des données|Gestione dati|Gestão de dados|Управление данными
语音|語音|Voice|音声|음성|Spracheingabe|Voz|Voix|Voce|Voz|Голос
应用快照|應用程式快照|App snapshots|スナップショット|앱 스냅샷|App-Aufnahmen|Capturas|Captures|Istantanee|Capturas|Снимки
浏览器|瀏覽器|Browser|ブラウザー|브라우저|Browser|Navegador|Navigateur|Browser|Navegador|Браузер
导入|匯入|Import|インポート|가져오기|Import|Importar|Importer|Importa|Importar|Импорт
设备存储|裝置儲存空間|Device storage|ストレージ|기기 저장소|Speicher|Almacenamiento|Stockage|Archiviazione|Armazenamento|Хранилище
资源管理|資源管理|Resources|リソース|리소스|Ressourcen|Recursos|Ressources|Risorse|Recursos|Ресурсы
数据与迁移|資料與移轉|Migration|移行|마이그레이션|Migration|Migración|Migration|Migrazione|Migração|Перенос
认证管理|驗證管理|Authentication|認証|인증|Anmeldung|Autenticación|Authentification|Autenticazione|Autenticação|Авторизация
插件|外掛程式|Plugins|プラグイン|플러그인|Plugins|Complementos|Extensions|Plugin|Plugins|Плагины
关于|關於|About|このアプリについて|정보|Info|Acerca de|À propos|Informazioni|Sobre|О программе
应用|應用程式|App|アプリ|앱|App|Aplicación|Application|App|Aplicativo|Приложение
数据与隐私|資料與隱私權|Data and privacy|データとプライバシー|데이터 및 개인정보|Datenschutz|Datos y privacidad|Confidentialité|Dati e privacy|Dados e privacidade|Данные и приватность
集成|整合|Integrations|連携|통합|Integrationen|Integraciones|Intégrations|Integrazioni|Integrações|Интеграции
编码|編碼|Coding|コーディング|코딩|Programmierung|Programación|Programmation|Programmazione|Programação|Программирование
系统|系統|System|システム|시스템|System|Sistema|Système|Sistema|Sistema|Система
搜索设置|搜尋設定|Search settings|設定を検索|설정 검색|Einstellungen suchen|Buscar ajustes|Rechercher|Cerca impostazioni|Pesquisar|Поиск
常规|一般|General|一般|일반|Allgemein|General|Général|Generali|Geral|Общие
界面显示语言|介面顯示語言|Display language|表示言語|표시 언어|Anzeigesprache|Idioma|Langue|Lingua|Idioma|Язык
在菜单栏中显示|在選單列中顯示|Show in menu bar|メニューバーに表示|메뉴 막대에 표시|In Menüleiste zeigen|Mostrar en el menú|Afficher dans la barre de menus|Mostra nella barra menu|Mostrar na barra de menus|Показать в меню
启动界面|啟動畫面|Startup view|起動画面|시작 화면|Startansicht|Vista inicial|Au démarrage|Avvio|Tela inicial|При запуске
新聊天|新聊天|New chat|新規チャット|새 채팅|Neuer Chat|Nuevo chat|Nouvelle discussion|Nuova chat|Nova conversa|Новый чат
上次打开的项目|上次開啟的專案|Last project|前回のプロジェクト|마지막 프로젝트|Letztes Projekt|Último proyecto|Dernier projet|Ultimo progetto|Último projeto|Последний проект
智能伙伴|智慧夥伴|Companion|パートナー|파트너|Begleiter|Compañero|Compagnon|Assistente|Companheiro|Помощник
退出|結束|Quit|終了|종료|Beenden|Salir|Quitter|Esci|Sair|Выйти
显示主窗口|顯示主視窗|Show main window|メイン画面を表示|기본 창 표시|Hauptfenster anzeigen|Mostrar ventana|Afficher la fenêtre|Mostra finestra|Mostrar janela|Показать окно
打开工作台|開啟工作台|Open dashboard|ホームを開く|대시보드 열기|Übersicht öffnen|Abrir inicio|Ouvrir l’accueil|Apri home|Abrir início|Открыть обзор
立即检查全部启用任务|立即檢查所有啟用的任務|Run enabled tasks|有効なタスクを実行|사용 중인 작업 실행|Aktive Aufgaben ausführen|Ejecutar tareas activas|Lancer les tâches actives|Esegui attività attive|Executar tarefas ativas|Запустить активные задачи
引擎离线|引擎離線|Engine offline|エンジンがオフライン|엔진 오프라인|Engine offline|Motor desconectado|Moteur hors ligne|Motore offline|Motor offline|Нет связи с движком
恢复全局调度|繼續所有排程|Resume scheduling|スケジュール再開|일정 재개|Planung fortsetzen|Reanudar programación|Reprendre la planification|Riprendi pianificazione|Retomar agendamento|Возобновить расписание
暂停全局调度|暫停所有排程|Pause scheduling|スケジュール停止|일정 중지|Planung anhalten|Pausar programación|Suspendre la planification|Sospendi pianificazione|Pausar agendamento|Приостановить расписание
条未读|則未讀|unread|件未読|읽지 않음|ungelesen|sin leer|non lus|non letti|não lidas|не прочитано
已暂停|已暫停|Paused|一時停止中|일시 중지|Pausiert|Pausado|En pause|In pausa|Pausado|Приостановлено
收起侧栏|收合側欄|Collapse sidebar|サイドバーを閉じる|사이드바 접기|Seitenleiste schließen|Contraer panel|Réduire la barre latérale|Riduci barra laterale|Recolher barra lateral|Свернуть панель
展开侧栏|展開側欄|Expand sidebar|サイドバーを開く|사이드바 펼치기|Seitenleiste öffnen|Expandir panel|Développer la barre latérale|Espandi barra laterale|Expandir barra lateral|Развернуть панель
首页上下文建议|首頁內容建議|Home suggestions|ホームの提案|홈 제안|Startvorschläge|Sugerencias|Suggestions|Suggerimenti|Sugestões|Предложения
继续|繼續|Continue|続ける|계속|Weiter|Continuar|Continuer|Continua|Continuar|Продолжить
忽略建议|略過建議|Dismiss|非表示|숨기기|Ausblenden|Ocultar|Masquer|Nascondi|Ocultar|Скрыть
撤销忽略|復原|Undo|元に戻す|실행 취소|Rückgängig|Deshacer|Annuler|Annulla|Desfazer|Отменить
跟随系统|跟隨系統|System|システム|시스템|System|Sistema|Système|Sistema|Sistema|Система`
    .split("\n")
    .map((line) => {
      const values = line.split("|");
      return [values[0], values] as const;
    }),
);
/** 仅在明确选择「跟随系统」后读取系统语言，旧数据仍按简体中文显示。 */
export function displayLocale(choice: unknown, system: string) {
  if (choice === "跟随系统") {
    if (/^zh-(tw|hk|mo|hant)/i.test(system)) return "zh-TW";
    const base = system.split("-")[0].toLowerCase();
    return localeTags.includes(base) ? base : "zh-CN";
  }
  return localeTags[names.indexOf(String(choice))] ?? "zh-CN";
}
/** 菜单、侧栏与设置使用同一份静态词表，未翻译条目回退原文。 */
export function desktopLabels(locale: string) {
  const column = localeTags.indexOf(locale);
  return (name: string) => messages.get(name)?.[column] ?? name;
}
