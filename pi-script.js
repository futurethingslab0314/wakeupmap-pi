const flagRegionNames = new Map();
const normalizeFlagCountry = value => String(value || '').trim().normalize('NFKC').toLowerCase();

function flagCountryCode(country, fallback) {
    if (!flagRegionNames.size) {
        const english = new Intl.DisplayNames(['en'], {type: 'region', fallback: 'none'});
        const chinese = new Intl.DisplayNames(['zh-TW'], {type: 'region', fallback: 'none'});
        for (let first = 65; first <= 90; first++) {
            for (let second = 65; second <= 90; second++) {
                const code = String.fromCharCode(first, second);
                if (code === 'ZZ' || !english.of(code)) continue;
                for (const name of [code, english.of(code), chinese.of(code)]) {
                    if (name) flagRegionNames.set(normalizeFlagCountry(name), code);
                }
            }
        }
    }
    const name = normalizeFlagCountry(country);
    return flagRegionNames.get(name) || (!name ? flagRegionNames.get(normalizeFlagCountry(fallback)) : undefined);
}

function updateCountryFlag(image, country, fallback) {
    if (!image) return;
    const code = flagCountryCode(country, fallback);
    image.style.display = code ? 'block' : 'none';
    if (!code) {
        image.removeAttribute('src');
        return;
    }
    image.alt = country || code;
    image.onerror = () => { image.style.display = 'none'; };
    const source = `https://flagcdn.com/96x72/${code.toLowerCase()}.png`;
    if (image.getAttribute('src') !== source) image.src = source;
}

// Raspberry Pi 專用甦醒地圖腳本
// 簡化版本，專為 800x480 螢幕和固定使用者 "future" 設計

// 全域變數
let currentDataIdentifier = null;
let rawUserDisplayName = "";
function getConfiguredUserName() {
    try {
        const fromWindowEnv = (window && window.env && window.env.USER_NAME) ? String(window.env.USER_NAME).trim() : '';
        return fromWindowEnv && fromWindowEnv.length > 0 ? fromWindowEnv : 'YuPie';
    } catch (e) {
        return 'YuPie';
    }
}
rawUserDisplayName = getConfiguredUserName();
let globalLeafletMap = null;
let globalMarkerLayerGroup = null;
let historyLeafletMap = null;
let historyMarkerLayerGroup = null;
let currentGroupName = "Pi";  // 固定群組為 Pi
let initialLoadHandled = false;

// 主要互動地圖 (唯一地圖實例)
let mainInteractiveMap = null;
let dayCounter = 1; // Day 計數器

        // 軌跡線相關
let trajectoryLayer = null; // 軌跡線圖層
let trajectoryData = []; // 軌跡點數據
let lastJourneyEventId = null;
let awakeningHistory = null;
let awakeningHistoryRequest = null;
let historyMarkersLayer = null; // 歷史點位圖層

// 新增：狀態管理
let currentState = 'waiting'; // waiting, loading, result, error
window.currentState = currentState;

// 🔧 全域 updateResultData 函數，確保在所有作用域都可訪問
function updateResultData(data) {
    console.log('📊 updateResultData 被調用，數據:', data);
    
    // 更新天數
    const dayNumberEl = document.getElementById('dayNumber');
    if (dayNumberEl && data.day) {
        console.log('📊 updateResultData: 使用提供的 day 值:', data.day);
        dayNumberEl.textContent = data.day;
    }

    // 更新日期
    const wakeupDateEl = document.getElementById('wakeupDate');
    if (wakeupDateEl) {
        const currentDate = new Date();
        const month = String(currentDate.getMonth() + 1).padStart(2, '0');
        const day = String(currentDate.getDate()).padStart(2, '0');
        const year = currentDate.getFullYear();
        const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][currentDate.getDay()];
        wakeupDateEl.textContent = `${month}/${day}/${year} ${weekday}`;
    }

    // 更新城市名稱
    const cityNameEl = document.getElementById('cityName');
    if (cityNameEl && data.city) {
        cityNameEl.textContent = data.city;
    }

    // 更新國家名稱和國旗
    const countryNameEl = document.getElementById('countryName');
    const countryFlagEl = document.getElementById('countryFlag');
    if (countryNameEl && data.country) {
        countryNameEl.textContent = data.country;
    }
    updateCountryFlag(countryFlagEl, data.country, data.countryCode);

    // 更新座標
    if (data.latitude && data.longitude) {
        const coordinatesEl = document.getElementById('coordinates');
        if (coordinatesEl) {
            coordinatesEl.textContent = `${data.latitude.toFixed(4)}, ${data.longitude.toFixed(4)}`;
        }
        
        // 🔧 地圖初始化已統一到 loadHistoryTrajectory，這裡不再重複調用
        console.log('🗺️ updateResultData: 座標已更新，等待結果地圖初始化');
    }

    // 更新問候語
    const localGreetingEl = document.getElementById('localGreeting');
    if (localGreetingEl && data.greeting) {
        localGreetingEl.textContent = `${data.greeting} (${data.language || 'Unknown'})`;
    }
}

// 🔧 確保初始狀態正確設定
function ensureInitialState() {
    console.log('🔧 確保初始狀態為 waiting');
    const waitingStateEl = document.getElementById('waitingState');
    const loadingStateEl = document.getElementById('loadingState');
    const resultStateEl = document.getElementById('resultState');
    const errorStateEl = document.getElementById('errorState');
    
    // 強制移除所有狀態的 active 類別
    [waitingStateEl, loadingStateEl, resultStateEl, errorStateEl].forEach(el => {
        if (el) {
            el.classList.remove('active');
        }
    });
    
    // 確保 waiting 狀態顯示
    if (waitingStateEl) {
        waitingStateEl.classList.add('active');
        console.log('✅ 強制設定 waiting 狀態為 active');
    }
    
    currentState = 'waiting';
    window.currentState = currentState;
}

// DOM 元素（全域聲明，確保可訪問）
let findCityButton, resultTextDiv, countryFlagImg, mapContainerDiv, debugInfoSmall;
let userNameInput, setUserNameButton, currentUserIdSpan, currentUserDisplayNameSpan;
let historyListUl, historyMapContainerDiv, historyDebugInfoSmall, refreshHistoryButton;
let globalDateInput, refreshGlobalMapButton, globalTodayMapContainerDiv, globalTodayDebugInfoSmall;
let groupNameInput, groupFilterSelect, connectionStatus;

// 新增：顯示狀態元素
let waitingStateEl, resultStateEl, loadingStateEl, errorStateEl;
let cityNameEl, countryNameEl, greetingTextEl, coordinatesEl, errorMessageEl;

// 故事相關元素
let storyTextEl;

    // 🔧 日誌橋接函數：將前端日誌發送到後端日誌系統
    function logToBackend(level, message, data = null) {
        try {
            // 確保在HTML文檔載入後才操作DOM
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', () => logToBackend(level, message, data));
                return;
            }
            
            // 創建或更新隱藏的日誌元素供後端讀取
            let logElement = document.getElementById('frontend-log-bridge');
            if (!logElement) {
                logElement = document.createElement('div');
                logElement.id = 'frontend-log-bridge';
                logElement.style.cssText = 'display: none !important; position: absolute; left: -9999px;';
                document.body.appendChild(logElement);
                console.log('🔧 [日誌橋接] 創建日誌橋接元素');
            }
            
            const timestamp = new Date().toISOString();
            const logEntry = {
                timestamp,
                level,
                message,
                data: data ? (typeof data === 'string' ? data : JSON.stringify(data, null, 2).substring(0, 500)) : null
            };
            
            // 保存最新的日誌條目供後端讀取
            logElement.textContent = JSON.stringify(logEntry);
            logElement.setAttribute('data-timestamp', timestamp);
            logElement.setAttribute('data-level', level);
            
            // 同時在瀏覽器console中顯示
            console.log(`🔗 [日誌橋接-${level}] ${message}`, data || '');
            
        } catch (error) {
            console.error('❌ 日誌橋接失敗:', error);
        }
    }

    // 將logToBackend設為全域函數，並立即測試
    window.logToBackend = logToBackend;
    
    // 🔧 立即測試日誌橋接功能
    setTimeout(() => {
        logToBackend('INFO', '🔧 [系統] 日誌橋接系統已初始化');
    }, 100);

// 🔧 重新啟用 piStoryReady 事件處理器，現在僅用於故事顯示
// 監聽樹莓派傳來的故事內容（Firebase上傳已由後端處理）
window.addEventListener('piStoryReady', (event) => {
    const message = '===== piStoryReady事件觸發！=====';
    logToBackend('INFO', '🎵 [故事事件] ' + message);
    logToBackend('INFO', '🎵 [故事事件] 收到樹莓派傳來的故事內容（僅用於顯示）', event.detail);
    
    console.log('🎵 [故事事件] ' + message);
    console.log('🎵 [故事事件] 收到樹莓派傳來的故事內容:', event.detail);
    console.log('🎵 [故事事件] 事件詳細數據:', JSON.stringify(event.detail, null, 2));
    
    // 🔍 詳細檢查故事內容
    if (event.detail && event.detail.story) {
        const storyLength = event.detail.story.length;
        const storyPreview = event.detail.story.substring(0, 100) + '...';
        logToBackend('INFO', `✅ [故事事件] 故事內容存在，長度: ${storyLength}`);
        logToBackend('INFO', `📖 [故事事件] 故事內容預覽: ${storyPreview}`);
        console.log('✅ [故事事件] 故事內容存在，長度:', storyLength);
        console.log('📖 [故事事件] 故事內容預覽:', storyPreview);
    } else {
        logToBackend('WARN', '⚠️ [故事事件] 故事內容不存在或為空！');
        console.warn('⚠️ [故事事件] 故事內容不存在或為空！');
    }
    
    if (event.detail && event.detail.greeting) {
        logToBackend('INFO', `✅ [故事事件] 問候語存在: ${event.detail.greeting}`);
        console.log('✅ [故事事件] 問候語存在:', event.detail.greeting);
    } else {
        logToBackend('WARN', '⚠️ [故事事件] 問候語不存在！');
        console.warn('⚠️ [故事事件] 問候語不存在！');
    }
    
    // 故事資料由後端整理後，前端只負責顯示與同步到 Notion
    logToBackend('INFO', '📊 [故事顯示] 後端已整理故事內容，前端僅更新顯示');
    console.log('📊 [故事顯示] 後端已整理故事內容，前端僅更新顯示');
    
    // 🔧 前端僅負責故事內容顯示，不再處理Firebase上傳
    const storyData = event.detail;
    
    if (storyData && (storyData.fullContent || storyData.story)) {
        console.log('🔍 piStoryReady: 檢查 Notion 同步狀態，使用者:', rawUserDisplayName);
        console.log('🔥 piStoryReady事件觸發，開始使用 Notion 最新資料');
        console.log('📊 後端傳來的故事數據:', storyData);
        
        // 使用後端傳來的數據，並在後續同步到 Notion
        if (!rawUserDisplayName) {
            console.error('❌ piStoryReady: 使用者名稱未設定，使用後端傳來的數據');
            
            const finalDay = storyData.day || 1;
            const resultData = {
                city: storyData.city || 'Unknown City',
                country: storyData.country || 'Unknown Country',
                countryCode: storyData.countryCode || 'XX',
                latitude: storyData.latitude || 0,
                longitude: storyData.longitude || 0,
                greeting: storyData.greeting || 'Good Morning!',
                language: storyData.language || 'English',
                story: storyData.story || 'No story available',
                day: finalDay,
                flag: storyData.countryCode ? `https://flagcdn.com/96x72/${storyData.countryCode.toLowerCase()}.png` : ''
            };
            
            // 🔧 標記語音故事即將顯示，避免 updateResultData 生成新故事
            window.voiceStoryDisplayed = true;
            window.voiceStoryContent = storyData.fullContent || storyData.story;
            console.log('✅ [Firebase未初始化分支] 標記語音故事即將顯示');
            
            updateResultData(resultData);
            
            const storyTextEl = document.getElementById('storyText');
            if (storyTextEl) {
                storyTextEl.textContent = '剛起床，正在清喉嚨，準備為你朗誦你的甦醒日誌.....';
                setTimeout(() => {
                    console.log('🎬 使用後端傳來的故事內容:', storyData.fullContent || storyData.story);
                    startStoryTypewriter(storyData.fullContent || storyData.story);
                }, 1000);
            }
            return;
        }
        const finalStory = storyData.story || storyData.fullContent || '';
        const resultData = {
            city: storyData.city || '',
            country: storyData.country || '',
            countryCode: storyData.countryCode || '',
            latitude: storyData.latitude || 0,
            longitude: storyData.longitude || 0,
            greeting: storyData.greeting || '',
            language: storyData.language || '',
            story: finalStory,
            day: storyData.day || 1,
            flag: storyData.countryCode ? `https://flagcdn.com/96x72/${storyData.countryCode.toLowerCase()}.png` : ''
        };

        window.voiceStoryDisplayed = true;
        window.voiceStoryContent = finalStory;
        updateResultData(resultData);
        setState('result');

        void showAwakeningMap(window.currentCityData, resultData.greeting).catch(error => {
            console.warn('無法顯示甦醒地圖', error);
        });

        const storyElement = document.getElementById('storyText');
        if (storyElement && finalStory) {
            storyElement.textContent = '剛起床，正在清喉嚨，準備為你朗誦你的甦醒日誌.....';
            setTimeout(() => {
                if (lastJourneyEventId) return;
                console.log('🔥 顯示最終故事內容:', finalStory);
                startStoryTypewriter(finalStory);
            }, 1000);
        }
    }
});

    // 取得 DOM 元素
    console.log('🔍 正在取得 DOM 元素...');
    try {
        findCityButton = document.getElementById('findCityButton');
        resultTextDiv = document.getElementById('resultText');
        countryFlagImg = document.getElementById('countryFlag');
        mapContainerDiv = document.getElementById('mapContainer');
        debugInfoSmall = document.getElementById('debugInfoSmall');
        userNameInput = document.getElementById('userName');
        setUserNameButton = document.getElementById('setUserNameButton');
        currentUserIdSpan = document.getElementById('currentUserId');
        currentUserDisplayNameSpan = document.getElementById('currentUserDisplayName');
        historyListUl = document.getElementById('historyList');
        historyMapContainerDiv = document.getElementById('historyMapContainer');
        historyDebugInfoSmall = document.getElementById('historyDebugInfo');
        refreshHistoryButton = document.getElementById('refreshHistoryButton');
        globalDateInput = document.getElementById('globalDate');
        refreshGlobalMapButton = document.getElementById('refreshGlobalMapButton');
        globalTodayMapContainerDiv = document.getElementById('globalTodayMapContainer');
        globalTodayDebugInfoSmall = document.getElementById('globalTodayDebugInfo');
        groupNameInput = document.getElementById('groupName');
        groupFilterSelect = document.getElementById('groupFilter');
        connectionStatus = document.getElementById('connectionStatus');

        // 新增：獲取狀態顯示元素
        waitingStateEl = document.getElementById('waitingState');
        resultStateEl = document.getElementById('resultState');
        loadingStateEl = document.getElementById('loadingState');
        errorStateEl = document.getElementById('errorState');
        cityNameEl = document.getElementById('cityName');
        countryNameEl = document.getElementById('countryName');
        greetingTextEl = document.getElementById('localGreeting');
        coordinatesEl = document.getElementById('coordinates');
        errorMessageEl = document.getElementById('errorMessage');
        
        // 獲取故事相關元素
        storyTextEl = document.getElementById('storyText');
        
        console.log('🔍 重要元素檢查:', {
            debugInfoSmall: debugInfoSmall ? '找到' : '未找到',
            storyTextEl: storyTextEl ? '找到' : '未找到',
            greetingTextEl: greetingTextEl ? '找到' : '未找到',
            coordinatesEl: coordinatesEl ? '找到' : '未找到'
        });

        console.log('✅ DOM 元素取得完成');
        console.log('🔘 findCityButton:', findCityButton ? '找到' : '未找到');
        console.log('🔘 setUserNameButton:', setUserNameButton ? '找到' : '未找到');
        console.log('🔘 findCityButton.disabled:', findCityButton ? findCityButton.disabled : 'N/A');
        console.log('🎨 顯示狀態元素:', {
            waiting: waitingStateEl ? '找到' : '未找到',
            result: resultStateEl ? '找到' : '未找到',
            loading: loadingStateEl ? '找到' : '未找到',
            error: errorStateEl ? '找到' : '未找到'
        });

    } catch (error) {
        console.error('❌ DOM 元素取得失敗:', error);
    }

    // 基於時間分鐘數計算目標緯度
    function calculateTargetLatitudeFromTime() {
        const now = new Date();
        const hours = now.getHours();
        const minutes = now.getMinutes();
        
        // 驗證時間數值
        if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
            console.error('❌ 無效的時間數值:', { hours, minutes });
            console.log('⚠️  使用預設緯度: 0 (赤道)');
            return 0;
        }
        
        // 特例時間段檢查 (7:50-8:10)
        if ((hours === 7 && minutes >= 50) || (hours === 8 && minutes <= 10)) {
            console.log(`時間: ${hours}:${minutes.toString().padStart(2, '0')} -> 特例時間段，使用赤道附近`);
            return 'local';
        }
        
        // 線性映射：0分=北緯70度，30分≈赤道0度，59分=南緯70度
        const targetLatitude = 70 - (minutes * 140 / 59);
        
        // 驗證計算結果
        if (isNaN(targetLatitude) || targetLatitude < -90 || targetLatitude > 90) {
            console.error('❌ 無效的緯度計算結果:', targetLatitude);
            console.log('⚠️  使用預設緯度: 0 (赤道)');
            return 0;
        }
        
        console.log(`時間: ${hours}:${minutes.toString().padStart(2, '0')} -> 目標緯度: ${targetLatitude.toFixed(2)}度`);
        
        return targetLatitude;
    }

    // 更新連線狀態
function updateConnectionStatus(connected) {
        console.log('🔗 更新連線狀態:', connected ? '已連線' : '離線');
        if (connectionStatus) {
            connectionStatus.className = connected ? 'status-dot' : 'status-dot offline';
        }
    }

    // 新增：狀態管理函數
    function setState(newState, message = '', showWorld = true) {
        console.log(`🔄 狀態切換: ${currentState} -> ${newState}`);
        
        try {
            currentState = newState;
            window.currentState = newState;

            // 獲取所有狀態元素
            const waitingStateEl = document.getElementById('waitingState');
            const loadingStateEl = document.getElementById('loadingState');
            const resultStateEl = document.getElementById('resultState');
            const errorStateEl = document.getElementById('errorState');

            console.log('🔍 狀態元素檢查:', {
                waiting: !!waitingStateEl,
                loading: !!loadingStateEl,
                result: !!resultStateEl,
                error: !!errorStateEl
            });

            // 移除所有 active 類別
            [waitingStateEl, loadingStateEl, resultStateEl, errorStateEl].forEach(el => {
                if (el) {
                    el.classList.remove('active');
                }
            });

            // 根據新狀態啟動相應元素
            switch (newState) {
                case 'waiting':
                    if (waitingStateEl) {
                        waitingStateEl.classList.add('active');
                        console.log('✅ 等待狀態啟動');
                    } else {
                        console.error('❌ 等待狀態元素未找到');
                    }
                    break;
                case 'loading':
                    if (loadingStateEl) {
                        loadingStateEl.classList.add('active');
                        console.log('✅ 載入狀態啟動');
                    } else {
                        console.error('❌ 載入狀態元素未找到');
                    }
                    break;
                case 'result':
                    if (resultStateEl) {
                        resultStateEl.classList.add('active');
                        console.log('✅ 結果狀態啟動');
                        console.log('🔍 結果狀態詳細信息:', {
                            element: resultStateEl,
                            hasActiveClass: resultStateEl.classList.contains('active'),
                            allClasses: Array.from(resultStateEl.classList),
                            children: resultStateEl.children.length,
                            innerHTML: resultStateEl.innerHTML.substring(0, 200) + '...'
                        });
                        
                        // 檢查結果狀態內的子元素
                        const childElements = resultStateEl.querySelectorAll('*');
                        console.log('🔍 結果狀態子元素數量:', childElements.length);
                        
                        const infoPanel = resultStateEl.querySelector('.result-info-panel');
                        const voiceBar = resultStateEl.querySelector('.voice-loading-bar');
                        const coordInfo = resultStateEl.querySelector('.coordinate-info');
                        
                        console.log('🔍 結果狀態關鍵子元素:', {
                            infoPanel: !!infoPanel,
                            voiceBar: !!voiceBar,
                            coordInfo: !!coordInfo
                        });
                        
                    } else {
                        console.error('❌ 結果狀態元素未找到');
                    }
                    // 結果狀態不需要重新初始化地圖，因為已經在頁面載入時初始化了
                    break;
                case 'error':
                    if (errorStateEl) {
                        errorStateEl.classList.add('active');
                        console.log('✅ 錯誤狀態啟動');
                        
                        // 處理錯誤消息
                        if (message) {
                            const errorMessageEl = errorStateEl.querySelector('.error-message');
                            if (errorMessageEl) {
                                errorMessageEl.textContent = message;
                            }
                        }
                    } else {
                        console.error('❌ 錯誤狀態元素未找到');
                    }
                    break;
                default:
                    console.warn(`⚠️ 未知的狀態: ${newState}`);
            }

            if (newState === 'waiting' || (newState === 'loading' && showWorld)) {
                void showHistoryOverview();
            }
            console.log(`✅ 狀態切換完成: ${newState}`);

        } catch (e) {
            console.error('❌ 狀態切換失敗:', e);
        }
    }

    // 移除重複的 setState 定義

    // 分頁切換功能
    function initializeTabButtons() {
        console.log('📑 初始化分頁按鈕...');
        const tabButtons = document.getElementsByClassName('tab-button');
        
        Array.from(tabButtons).forEach(button => {
            button.addEventListener('click', function() {
                const targetTab = this.getAttribute('data-tab');
                console.log('📑 切換到分頁:', targetTab);
                showTab(targetTab);
            });
        });
        console.log(`✅ 已設定 ${tabButtons.length} 個分頁按鈕`);
    }

    function showTab(tabName) {
        // 隱藏所有分頁內容
        const tabContents = document.getElementsByClassName("tab-content");
        for (let i = 0; i < tabContents.length; i++) {
            tabContents[i].classList.remove("active");
        }

        // 移除所有按鈕的活動狀態
        const tabButtons = document.getElementsByClassName("tab-button");
        for (let i = 0; i < tabButtons.length; i++) {
            tabButtons[i].classList.remove("active");
        }

        // 顯示選中的分頁
        const targetTab = document.getElementById(tabName);
        if (targetTab) {
            targetTab.classList.add("active");
        }

        // 啟動對應的按鈕
        const targetButton = document.getElementById(`tabButton-${tabName}`);
        if (targetButton) {
            targetButton.classList.add("active");
        }

        // 根據分頁載入對應內容
        switch(tabName) {
            case 'HistoryTab':
                if (!historyLeafletMap) {
                    initHistoryMap();
                }
                break;
            case 'GlobalTodayMapTab':
                if (!globalLeafletMap) {
                    initGlobalMap();
                }
                break;
        }
    }

    // 初始化歷史地圖
    function initHistoryMap() {
        try {
            if (historyLeafletMap) {
                historyLeafletMap.remove();
            }

            historyLeafletMap = L.map('historyMapContainer', {
                zoomControl: true,
                scrollWheelZoom: false
            }).setView([25, 121], 2);

            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors',
                maxZoom: 18
            }).addTo(historyLeafletMap);

            historyMarkerLayerGroup = L.layerGroup().addTo(historyLeafletMap);

            setTimeout(() => {
                historyLeafletMap.invalidateSize();
            }, 100);

            console.log('✅ 歷史地圖初始化完成');
        } catch (error) {
            console.error('❌ 歷史地圖初始化失敗:', error);
        }
    }

    // 初始化全球地圖
    function initGlobalMap() {
        try {
            if (globalLeafletMap) {
                globalLeafletMap.remove();
            }

            globalLeafletMap = L.map('globalTodayMapContainer', {
                zoomControl: true,
                scrollWheelZoom: false
            }).setView([25, 121], 2);

            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OpenStreetMap contributors',
                maxZoom: 18
            }).addTo(globalLeafletMap);

            globalMarkerLayerGroup = L.layerGroup().addTo(globalLeafletMap);

            setTimeout(() => {
                globalLeafletMap.invalidateSize();
            }, 100);

            console.log('✅ 全球地圖初始化完成');
        } catch (error) {
            console.error('❌ 全球地圖初始化失敗:', error);
        }
    }

    // 載入使用者資料
    async function loadUserData() {
        console.log('👤 載入使用者資料被呼叫');
        try {
            if (!setUserNameButton) {
                console.error('❌ setUserNameButton 元素未找到');
                return;
            }

            setUserNameButton.disabled = true;
            setUserNameButton.textContent = '載入中...';
            console.log('🔄 按鈕狀態已更新為載入中');

            // 以 window.env.USER_NAME 為主，沒有就固定使用 YuPie
            rawUserDisplayName = getConfiguredUserName();
            if (userNameInput) userNameInput.value = rawUserDisplayName;

            // 更新顯示
            if (currentUserIdSpan) currentUserIdSpan.textContent = rawUserDisplayName;
            if (currentUserDisplayNameSpan) currentUserDisplayNameSpan.textContent = rawUserDisplayName;

            // 啟用開始按鈕
            if (findCityButton) {
                findCityButton.disabled = false;
                console.log('✅ 開始這一天按鈕已啟用');
            } else {
                console.error('❌ findCityButton 元素未找到');
            }
            
            setUserNameButton.textContent = '載入完成';
            console.log('✅ 使用者資料載入完成:', rawUserDisplayName);
            
            setTimeout(() => {
                if (setUserNameButton) {
                    setUserNameButton.textContent = '載入資料';
                    setUserNameButton.disabled = false;
                }
            }, 2000);

        } catch (error) {
            console.error('❌ 載入使用者資料失敗:', error);
            if (setUserNameButton) {
                setUserNameButton.textContent = '載入失敗';
                setUserNameButton.disabled = false;
            }
        }
    }

    // 開始這一天
    async function postSharedAwakening(path, payload) {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(60000)
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || '甦醒同步失敗');
        return data;
    }

    function requestJourney(action, values = {}) {
        return postSharedAwakening('/api/journey', {action, userName: getConfiguredUserName(), ...values});
    }

    async function peekJourney(carryPrevious = false, recordId) {
        const requestId = crypto.randomUUID();
        const clientPressedAt = new Date().toISOString();
        const clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        for (let attempt = 0; attempt < 40; attempt++) {
            const result = await requestJourney('peek', {requestId, carryPrevious, recordId, clientPressedAt, clientTimeZone});
            if (result.event) return result;
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
        throw new Error('旅程事件尚未準備完成');
    }

    let lastJourneyPressCount = 0;
    let selectedJourneyEventId;

    function beginJourneyLoading(journey) {
        const loading = document.getElementById('loadingState');
        loading?.classList.add('journey-loading');
        if (!mainInteractiveMap) initMainInteractiveMap();
        const map = mainInteractiveMap;
        if (!map) return () => loading?.classList.remove('journey-loading');

        if (historyMarkersLayer) historyMarkersLayer.remove();
        if (trajectoryLayer) trajectoryLayer.remove();
        map.closePopup();
        const latest = journey.events.at(-1);
        const point = latest?.point || [journey.record.latitude, journey.record.longitude];
        const route = latest?.route || [];
        historyMarkersLayer = L.layerGroup().addTo(map);
        for (const event of journey.events) {
            if (event.route.length > 1) {
                L.polyline(event.route, {color: '#17623d', weight: 3, opacity: 0.65}).addTo(historyMarkersLayer);
            }
            L.circleMarker(event.point, {radius: 4, color: '#17623d', fillOpacity: 0.6, weight: 1})
                .addTo(historyMarkersLayer);
        }

        const path = route.map(coordinates => L.latLng(coordinates));
        if (path.length > 1) {
            const destination = L.latLng(point);
            if (!path[path.length - 1].equals(destination)) path.push(destination);
            map.fitBounds(L.latLngBounds(path), {maxZoom: 15, padding: [50, 62], animate: false});
        } else {
            map.setView(point, 15, {animate: false});
        }

        const overlay = L.layerGroup().addTo(map);
        const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const dot = L.circleMarker(reducedMotion ? point : path[0] || point, {
            radius: 6, color: '#175937', fillColor: '#00ff00', fillOpacity: 1, weight: 2, interactive: false,
        }).addTo(overlay);
        dot.bringToFront();
        const distances = [0];
        for (let index = 1; index < path.length; index++) {
            distances.push(distances[index - 1] + path[index - 1].distanceTo(path[index]));
        }
        const length = distances[distances.length - 1];
        const travelTime = length > 0 ? 2600 : 0;
        const start = performance.now();
        let segment = 1;
        let frame;
        let lastFrame = 0;
        let settled = false;

        function animateDot(now) {
            frame = requestAnimationFrame(animateDot);
            if (now - lastFrame < 32) return;
            lastFrame = now;
            const elapsed = now - start;
            if (elapsed < travelTime) {
                const traveled = length * elapsed / travelTime;
                while (segment < distances.length - 1 && distances[segment] <= traveled) segment++;
                const from = path[segment - 1];
                const to = path[segment];
                const fraction = (traveled - distances[segment - 1]) / (distances[segment] - distances[segment - 1]);
                dot.setLatLng([from.lat + (to.lat - from.lat) * fraction, from.lng + (to.lng - from.lng) * fraction]);
                return;
            }
            if (!settled) {
                dot.setLatLng(point);
                settled = true;
            }
            dot.setRadius(6 + 2 * (1 - Math.cos((elapsed - travelTime) * Math.PI / 850)));
        }

        if (!reducedMotion) frame = requestAnimationFrame(animateDot);
        return () => {
            if (frame !== undefined) cancelAnimationFrame(frame);
            overlay.remove();
            loading?.classList.remove('journey-loading');
        };
    }

    function showJourneyEvent(journey, focus = true, reveal = false) {
        const latest = journey.event || journey.events.at(-1);
        if (!latest) return;
        lastJourneyEventId = latest.id;
        lastJourneyPressCount = (journey.presses || []).length;
        const event = focus ? latest : journey.events.find(item => item.id === selectedJourneyEventId) || latest;
        if (currentState !== 'result') setState('result');

        function renderStory(selected) {
            selectedJourneyEventId = selected.id;
            window.voiceStoryContent = selected.story;
            window.voiceStoryDisplayed = true;
            const byId = id => document.getElementById(id);
            byId('cityName').textContent = journey.record.city_zh || journey.record.city;
            byId('countryName').textContent = journey.record.country_zh || journey.record.country;
            byId('localGreeting').textContent = selected.title;
            byId('coordinates').textContent = selected.point.map(value => value.toFixed(4)).join(', ');
            byId('wakeupDate').textContent = new Date(selected.pressedAt).toLocaleDateString('zh-TW');
            byId('journeyLocalTime').textContent = selected.localTime + ' · ' + selected.place;
            byId('journeyLocalTime').hidden = false;
            byId('reservationDistance').hidden = true;
            updateCountryFlag(byId('countryFlag'), journey.record.country);
            stopTypeWriterEffect();
            byId('storyText').textContent = selected.story;
            fitResultStory(selected.story);
        }

        renderStory(event);
        if (!mainInteractiveMap) initMainInteractiveMap();
        const map = mainInteractiveMap;
        if (!map) return;
        if (historyMarkersLayer) historyMarkersLayer.remove();
        if (trajectoryLayer) trajectoryLayer.remove();
        historyMarkersLayer = L.layerGroup().addTo(map);
        function centerForPoint(point, zoom) {
            const width = document.querySelector('#resultState .result-info-panel')?.offsetWidth || 0;
            const center = map.project(point, zoom).subtract(L.point(width / 2, 0));
            return map.unproject(center, zoom);
        }
        function selectPhotoEvent(selected) {
            window.wakeupJourneyPhotoSelection = {
                event: selected, map, layer: historyMarkersLayer, userName: getConfiguredUserName(), recordId: journey.record.id
            };
        }
        selectPhotoEvent(event);
        if (focus) map.setView(centerForPoint(event.point, 15), 15, {animate: false});
        window.drawJourneyNodes(map, historyMarkersLayer, journey.events, journey.presses || [], {
            activeId: event.id,
            openActive: focus,
            revealActive: reveal,
            autoPan: false,
            ordered: true,
            centerForPoint,
            groupLabel: count => `展開 ${count} 個偷看節點`,
            onSelect: id => {
                const selected = journey.events.find(item => item.id === id);
                if (selected) {
                    renderStory(selected);
                    selectPhotoEvent(selected);
                }
            },
        });
    }

    let lastDisplayedAwakeningId;
    let syncingJourney = false;

    function showSyncedAwakening(record, force = false) {
        const story = (record?.story_zh || record?.story || '').trim();
        const greeting = (record?.greeting || '').trim();
        if (!record?.id || (!force && record.id === lastDisplayedAwakeningId) || !story || !greeting
            || greeting.startsWith('AWAKE //') || !record.city || !record.country
            || !Number.isFinite(record.latitude) || !Number.isFinite(record.longitude)) return;
        lastDisplayedAwakeningId = record.id;
        const city = {
            id: record.id,
            name: record.city,
            country: record.country,
            latitude: record.latitude,
            longitude: record.longitude,
            recordedAt: record.wakePressedAt || record.recordedAtDate || record.recordedAt,
            wakeTargetCity: record.wakeTargetCity,
            wakeTargetCityZh: record.wakeTargetCityZh,
            wakeTargetLatitude: record.wakeTargetLatitude,
            wakeTargetLongitude: record.wakeTargetLongitude,
            wakeDistanceKm: record.wakeDistanceKm,
        };
        window.currentCityData = city;
        // Use the saved story as-is, without invoking Pi story generation or playback.
        window.voiceStoryDisplayed = true;
        window.voiceStoryContent = story;
        window.wakeupJourneyPhotoSelection = null;
        document.getElementById('journeyLocalTime').hidden = true;
        stopTypeWriterEffect();
        updateResultData({...city, city: record.city_zh || city.name, greeting, story});
        document.getElementById('localGreeting').textContent = greeting;
        document.getElementById('coordinates').textContent = [city.latitude, city.longitude]
            .map(value => value.toFixed(4)).join(', ');
        document.getElementById('storyText').textContent = story;
        setState('result');
        fitResultStory(story);
        void showAwakeningMap(city, greeting).catch(error => console.warn('無法顯示同步甦醒地圖', error));
        return true;
    }

    async function syncJourneyEvent() {
        if (syncingJourney || document.hidden || currentState === 'loading') return;
        syncingJourney = true;
        try {
            const journey = await requestJourney('read', {carryPrevious: true});
            const event = journey.events.at(-1);
            if (document.hidden || currentState === 'loading') return;
            if (!event) {
                if (currentState === 'waiting') showSyncedAwakening(journey.record);
                return;
            }
            lastDisplayedAwakeningId = journey.record?.id;
            if (event.id !== lastJourneyEventId) showJourneyEvent(journey);
            else if (currentState === 'result' && (journey.presses || []).length !== lastJourneyPressCount) {
                showJourneyEvent(journey, false);
            }
        } catch (error) {
            console.warn('無法同步旅程', error);
        } finally {
            syncingJourney = false;
        }
    }

    async function confirmSharedAwakening() {
        const input = {
            action: 'wake-map-daily',
            userName: rawUserDisplayName,
            clientIsoTime: new Date().toISOString(),
            clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
        };
        let result = await postSharedAwakening('/api/shared-awakening', input);
        for (let attempt = 0; !result.record && attempt < 20; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 700));
            result = await postSharedAwakening('/api/shared-awakening', input);
        }
        return result;
    }

    async function prepareSharedAwakeningContent(pageId) {
        const request = () => postSharedAwakening('/api/shared-awakening-content', {
            action: 'complete-awakening', pageId
        });
        let result = await request();
        for (let attempt = 0; result.pending && attempt < 40; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            result = await request();
        }
        if (!result.content?.greeting || !(result.content.storyZh || result.content.story)) {
            throw new Error('共用甦醒文尚未準備完成，請稍後重試');
        }
        if (result.imageJob) void postSharedAwakening('/api/shared-awakening-image', result.imageJob).catch(console.error);
        return result.content;
    }

    let wakeButtonFeedback;
    let wakeButtonFeedbackTimer;
    function buttonFeedback() {
        if (wakeButtonFeedback) return wakeButtonFeedback;
        const root = document.createElement('div');
        root.id = 'wakeup-button-progress';
        root.style.cssText = 'position:fixed;z-index:10100;left:50%;top:50%;transform:translate(-50%,-50%);pointer-events:none;color:#fff;background:#17241e;box-sizing:border-box;width:max-content;max-width:calc(100vw - 32px);padding:20px clamp(16px,4vw,40px);border-radius:12px;font-size:clamp(28px,4.5vw,56px);font-weight:700;line-height:1.2;text-align:center;overflow-wrap:anywhere;box-shadow:0 4px 18px #0005';
        const ring = document.createElement('div');
        ring.style.cssText = 'width:44px;height:44px;border-radius:50%;margin:0 auto 8px;display:grid;place-items:center';
        const center = document.createElement('span');
        center.style.cssText = 'width:34px;height:34px;border-radius:50%;background:#17241e';
        ring.append(center);
        const label = document.createElement('div');
        root.append(ring, label);
        document.body.append(root);
        return (wakeButtonFeedback = {root, ring, label});
    }

    window.wakeupButtonProgress = value => {
        if (value === null || value < 0.08) {
            if (wakeButtonFeedback) wakeButtonFeedback.root.hidden = true;
            return;
        }
        clearTimeout(wakeButtonFeedbackTimer);
        const {root, ring, label} = buttonFeedback();
        ring.hidden = false;
        ring.style.background = 'conic-gradient(#00ef46 ' + Math.round(value * 360) + 'deg, #45584d 0deg)';
        label.textContent = value === 1 ? '放開後定位今日的甦醒位置' : '長按甦醒';
        root.hidden = false;
    };

    function flashWakeButtonMessage(message) {
        clearTimeout(wakeButtonFeedbackTimer);
        const {root, ring, label} = buttonFeedback();
        ring.hidden = true;
        label.textContent = message;
        root.hidden = false;
        wakeButtonFeedbackTimer = setTimeout(() => { root.hidden = true; }, 2600);
    }

    async function startTheDay() {
        const intent = window.wakeupNextButtonIntent;
        window.wakeupNextButtonIntent = undefined;
        window.wakeupSteadyResult = false;
        // 立即設置調試標記
        window.debugStartTheDay = 'STARTED';
        
        // 🔧 重置語音故事標記，確保新的一天全新開始
        window.voiceStoryDisplayed = false;
        window.voiceStoryContent = null;
        window.piGeneratedStory = null;
        console.log('🔧 已重置語音故事標記');
        
        console.log('🌅 開始這一天被呼叫 (完整版本)');
        window.currentCityData = null;
        const recordedAt = new Date().toISOString();
        window.debugStartTheDay = 'INITIALIZED';

        // 標記這是完整版本
        startTheDay.isFullVersion = true;
        
        let stopJourneyLoading;
        try {
            console.log('🎯 準備設定載入狀態...');
            setState('loading', '', false);
            console.log('✅ 載入狀態已設定');

            if (findCityButton) {
                findCityButton.disabled = true;
                findCityButton.textContent = '尋找中...';
            }
            if (resultTextDiv) resultTextDiv.textContent = '正在尋找你的甦醒城市...';
            console.log('🔄 開始尋找甦醒城市');

            const carryPrevious = intent === 'peek';
            const known = await requestJourney('read', {carryPrevious});
            if (intent === 'wake' && known.record && showSyncedAwakening(known.record, true)) {
                lastJourneyEventId = known.events.at(-1)?.id;
                lastJourneyPressCount = (known.presses || []).length;
                window.wakeupSteadyResult = true;
                window.debugStartTheDay = 'JOURNEY_READY';
                return;
            }
            if (intent === 'peek' && !known.record) {
                setState('waiting');
                flashWakeButtonMessage('長按 2 秒開始甦醒');
                window.wakeupSteadyResult = true;
                window.debugStartTheDay = 'JOURNEY_READY';
                return;
            }
            if (known.record && intent !== 'wake') {
                stopJourneyLoading = beginJourneyLoading(known);
                const journey = await peekJourney(carryPrevious, carryPrevious ? known.record.id : undefined);
                stopJourneyLoading();
                stopJourneyLoading = undefined;
                showJourneyEvent(journey, true, true);
                window.debugStartTheDay = 'JOURNEY_READY';
                return;
            }
            void showHistoryOverview();
            lastJourneyEventId = null;
            const localTime = document.getElementById('journeyLocalTime');
            if (localTime) localTime.hidden = true;
            const shared = await confirmSharedAwakening();
            const record = shared.record;
            if (!record?.id) throw new Error('正在同步甦醒紀錄，請稍後重試');
            const content = await prepareSharedAwakeningContent(record.id);
            const city = {
                name: record.city,
                country: record.country,
                latitude: record.latitude,
                longitude: record.longitude,
                timezone: record.wakeTimeZone,
                recordedAt: record.wakePressedAt || record.recordedAtDate || record.recordedAt || recordedAt,
                id: record.id,
                sharedWakeRecordId: record.id,
                wakeTargetCity: record.wakeTargetCity,
                wakeTargetCityZh: record.wakeTargetCityZh,
                wakeTargetLatitude: record.wakeTargetLatitude,
                wakeTargetLongitude: record.wakeTargetLongitude,
                wakeDistanceKm: record.wakeDistanceKm,
                awakeningContent: {greeting: content.greeting, story: content.storyZh || content.story}
            };
            window.currentCityData = city;
            const sharedStory = content.storyZh || content.story;
            const restored = {...record, greeting: content.greeting, story_zh: sharedStory};
            const usesSubtitles = window.wakeupQueueAwakeningNarration?.({
                id: record.id, story: sharedStory, localGreeting: content.greeting,
                greetingLanguage: content.greetingLanguage
            });
            if (usesSubtitles && showSyncedAwakening(restored, true)) {
                window.wakeupSteadyResult = true;
                window.debugStartTheDay = 'JOURNEY_READY';
                return;
            }
            await displayAwakeningResult(city);
            if (currentState === 'result') lastDisplayedAwakeningId = record.id;
        } catch (error) {
            window.debugStartTheDay = 'ERROR: ' + (error.message || '定位失敗');
            console.error('❌ 開始這一天失敗:', error);
            console.error('❌ 錯誤堆疊:', error.stack);
            setState('error', error.message || '發生未知錯誤');
            updateConnectionStatus(false);
            
            // 延長等待時間到10秒，讓用戶有時間看到錯誤
            setTimeout(() => {
                console.log('🔄 從錯誤狀態恢復到等待狀態');
                setState('waiting');
                updateConnectionStatus(true);
            }, 10000);
        } finally {
            stopJourneyLoading?.();
            if (findCityButton) {
                findCityButton.disabled = false;
                findCityButton.textContent = '開始這一天';
            }
            console.log('🔄 重設按鈕狀態');
        }
    }

    // 新增：顯示甦醒結果
    async function displayAwakeningResult(cityData) {
        console.log('🎨 顯示甦醒結果:', cityData);
        
        try {
            // 設定城市名稱
            if (cityNameEl) {
                cityNameEl.textContent = cityData.name || cityData.city;
            }
            
            // 設定國家名稱
            if (countryNameEl) {
                countryNameEl.textContent = cityData.country;
            }
            
            // 設定國旗
            updateCountryFlag(countryFlagImg, cityData.country, cityData.country_iso_code);
            
            // 獲取並設定故事和問候語
            await generateAndDisplayStoryAndGreeting(cityData);
            
            // 設定座標資訊
            if (coordinatesEl) {
                coordinatesEl.textContent = 
                    `${cityData.latitude.toFixed(4)}°, ${cityData.longitude.toFixed(4)}°`;
            }
            
            // 設定結果文字（保持相容性）
            const resultText = `今天你在 ${cityData.name}, ${cityData.country} 甦醒！`;
            if (resultTextDiv) resultTextDiv.textContent = resultText;
            
            // 更新除錯資訊（保持相容性）
            if (debugInfoSmall) {
                debugInfoSmall.textContent = `緯度: ${cityData.latitude.toFixed(4)}, 經度: ${cityData.longitude.toFixed(4)}`;
            }
            
            // 🔧 修復：不立即切換到結果狀態，等待故事準備完成
            // setState('result'); // 改為在 piStoryReady 事件中切換
            console.log('🔄 城市資料已準備，等待語音和故事生成完成...');
            
            console.log('✅ 結果顯示完成');
            
        } catch (error) {
            console.error('❌ 顯示結果失敗:', error);
            setState('error', '顯示結果時發生錯誤');
        }
    }

    // 只允許樹莓派內容，generateAndDisplayStoryAndGreeting 只等待 piStoryReady，不再 fallback
    async function generateAndDisplayStoryAndGreeting(cityData) {
        console.log('📖 等待樹莓派生成甦醒故事和問候語...');
        console.log('🔍 重要：畫面將只顯示樹莓派傳來的故事，與語音播放保持一致');
        
        try {
            let receivedPiStory = false;
            const waitForPiStory = new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    if (!receivedPiStory) {
                        console.warn('⏱️ 等待樹莓派故事超時，但不使用備用方案');
                        console.warn('🔍 畫面將等待樹莓派故事，確保與語音播放一致');
                        reject(new Error('等待樹莓派故事超時'));
                    }
                }, 60000); // 延長到60秒，確保有足夠時間等待樹莓派
                
                const handlePiStory = (event) => {
                    receivedPiStory = true;
                    clearTimeout(timeout);
                    window.removeEventListener('piStoryReady', handlePiStory);
                    console.log('✅ 收到樹莓派故事，這將與語音播放內容一致');
                    resolve(event.detail);
                };
                
                window.addEventListener('piStoryReady', handlePiStory);
                
                // 檢查是否已經有故事內容
                if (window.piGeneratedStory) {
                    receivedPiStory = true;
                    clearTimeout(timeout);
                    console.log('✅ 使用已存在的樹莓派故事');
                    resolve(window.piGeneratedStory);
                }
            });
            
            const storyResult = await waitForPiStory;
            console.log('📖 收到樹莓派故事，與語音播放內容一致:', storyResult);
            
            // 獲取當前的 day 計數
            const q = query(
                collection(db, 'wakeup_records'),
                where('userId', '==', rawUserDisplayName)
            );
            const querySnapshot = await getDocs(q);
            const currentDay = querySnapshot.size;
            
            // 更新結果頁面數據 - 只使用樹莓派的故事
            const resultData = {
                city: cityData.name,
                country: cityData.country,
                countryCode: cityData.country_iso_code,
                latitude: cityData.latitude,
                longitude: cityData.longitude,
                greeting: storyResult.greeting,
                language: storyResult.language,
                story: storyResult.story,
                day: currentDay,
                flag: cityData.country_iso_code ? `https://flagcdn.com/96x72/${cityData.country_iso_code.toLowerCase()}.png` : ''
            };
            
            // 🔧 標記語音故事已顯示，避免 updateResultData 重複生成故事
            window.voiceStoryDisplayed = true;
            window.voiceStoryContent = storyResult.story;
            console.log('✅ [generateAndDisplayStoryAndGreeting] 標記語音故事已顯示');
            
            // 使用新的結果數據更新函數
            updateResultData(resultData);
            console.log('✅ 畫面顯示樹莓派故事，與語音播放一致');
            
        } catch (error) {
            console.error('❌ 未收到樹莓派故事內容，畫面將顯示等待狀態:', error);
            // 不再使用備用方案，保持與語音播放一致
            const storyTextEl = document.getElementById('storyText');
            if (storyTextEl) {
                storyTextEl.textContent = '等待樹莓派故事內容...與語音播放保持同步';
            }
        }
    }

    // === 所有備用故事生成函數已刪除 ===
    // 原因：確保畫面顯示與語音播放和 Firebase 存儲的故事完全一致
    // 現在只使用樹莓派傳來的故事內容，不再生成替代故事

    // 新增：初始化自定義縮放按鈕功能
    window.initCustomZoomControls = function initCustomZoomControls() {
        console.log('🔍 初始化自定義縮放按鈕');
        
        const zoomInButton = document.getElementById('zoomInButton');
        const zoomOutButton = document.getElementById('zoomOutButton');
        const zoomControls = document.querySelector('.map-zoom-controls');
        
        console.log('🔍 按鈕元素檢查:', {
            zoomInButton: !!zoomInButton,
            zoomOutButton: !!zoomOutButton,
            zoomControls: !!zoomControls
        });
        
        if (zoomControls) {
            console.log('🔍 縮放控制容器樣式:', {
                display: window.getComputedStyle(zoomControls).display,
                visibility: window.getComputedStyle(zoomControls).visibility,
                zIndex: window.getComputedStyle(zoomControls).zIndex,
                position: window.getComputedStyle(zoomControls).position,
                top: window.getComputedStyle(zoomControls).top,
                right: window.getComputedStyle(zoomControls).right
            });
        }
        
        if (!zoomInButton || !zoomOutButton) {
            console.warn('⚠️ 縮放按鈕元素未找到');
            return;
        }
        
        if (!mainInteractiveMap) {
            console.warn('⚠️ 主地圖實例未找到');
            return;
        }
        
        // 移除舊的事件監聽器
        const oldZoomIn = () => mainInteractiveMap.zoomIn();
        const oldZoomOut = () => mainInteractiveMap.zoomOut();
        zoomInButton.removeEventListener('click', oldZoomIn);
        zoomOutButton.removeEventListener('click', oldZoomOut);
        
        // 縮放按鈕事件監聽器 - 增強版本，強制綁定事件
        const handleZoomIn = (e) => {
            e.preventDefault();
            e.stopPropagation();
            console.log('🔍 縮放按鈕被點擊 (放大)');
            
            if (mainInteractiveMap) {
                const currentZoom = mainInteractiveMap.getZoom();
                const maxZoom = mainInteractiveMap.getMaxZoom();
                
                console.log('🔍 當前縮放:', currentZoom, '最大縮放:', maxZoom);
                
                if (currentZoom < maxZoom) {
                    mainInteractiveMap.zoomIn();
                    console.log('🔍 地圖放大，當前縮放級別:', currentZoom + 1);
                } else {
                    console.log('🔍 已達最大縮放級別');
                }
                
                if (typeof window.updateZoomButtonState === 'function') {
                    window.updateZoomButtonState();
                }
            } else {
                console.error('❌ 地圖實例不存在');
            }
        };
        
        const handleZoomOut = (e) => {
            e.preventDefault();
            e.stopPropagation();
            console.log('🔍 縮放按鈕被點擊 (縮小)');
            
            if (mainInteractiveMap) {
                const currentZoom = mainInteractiveMap.getZoom();
                const minZoom = mainInteractiveMap.getMinZoom();
                
                console.log('🔍 當前縮放:', currentZoom, '最小縮放:', minZoom);
                
                if (currentZoom > minZoom) {
                    mainInteractiveMap.zoomOut();
                    console.log('🔍 地圖縮小，當前縮放級別:', currentZoom - 1);
                } else {
                    console.log('🔍 已達最小縮放級別');
                }
                
                if (typeof window.updateZoomButtonState === 'function') {
                    window.updateZoomButtonState();
                }
            } else {
                console.error('❌ 地圖實例不存在');
            }
        };
        
        // 移除舊的事件監聽器並重新綁定
        zoomInButton.removeEventListener('click', handleZoomIn);
        zoomOutButton.removeEventListener('click', handleZoomOut);
        zoomInButton.addEventListener('click', handleZoomIn);
        zoomOutButton.addEventListener('click', handleZoomOut);
        
        // 也綁定觸摸事件，確保在觸控螢幕上也能工作
        zoomInButton.addEventListener('touchstart', handleZoomIn, { passive: false });
        zoomOutButton.addEventListener('touchstart', handleZoomOut, { passive: false });
        
        // 額外綁定 touchend 事件，提高觸控響應
        zoomInButton.addEventListener('touchend', (e) => {
            e.preventDefault();
            e.stopPropagation();
        }, { passive: false });
        zoomOutButton.addEventListener('touchend', (e) => {
            e.preventDefault();
            e.stopPropagation();
        }, { passive: false });
        
        // 監聽地圖縮放事件，更新按鈕狀態
        mainInteractiveMap.on('zoomend', window.updateZoomButtonState);
        
        // 初始更新按鈕狀態
        if (typeof window.updateZoomButtonState === 'function') {
            window.updateZoomButtonState();
        }
        
        console.log('✅ 自定義縮放按鈕初始化完成');
    }
    
    // 新增：更新縮放按鈕狀態
    window.updateZoomButtonState = function updateZoomButtonState() {
        if (!mainInteractiveMap) return;
        
        const zoomInButton = document.getElementById('zoomInButton');
        const zoomOutButton = document.getElementById('zoomOutButton');
        
        if (!zoomInButton || !zoomOutButton) return;
        
        const currentZoom = mainInteractiveMap.getZoom();
        const maxZoom = mainInteractiveMap.getMaxZoom();
        const minZoom = mainInteractiveMap.getMinZoom();
        
        // 更新放大按鈕狀態
        if (currentZoom >= maxZoom) {
            zoomInButton.disabled = true;
            zoomInButton.title = '已達最大縮放級別';
        } else {
            zoomInButton.disabled = false;
            zoomInButton.title = '放大';
        }
        
        // 更新縮小按鈕狀態
        if (currentZoom <= minZoom) {
            zoomOutButton.disabled = true;
            zoomOutButton.title = '已達最小縮放級別';
        } else {
            zoomOutButton.disabled = false;
            zoomOutButton.title = '縮小';
        }
        
        console.log(`🔍 縮放級別更新: ${currentZoom} (範圍: ${minZoom}-${maxZoom})`);
    }

    // 新增：顯示清喉嚨彈出對話框
    function showThroatClearingPopup() {
        console.log('😴 顯示清喉嚨提示');
        const popup = document.getElementById('throatClearingPopup');
        const overlay = document.getElementById('popupOverlay');
        
        if (popup && overlay) {
            popup.classList.add('show');
            overlay.classList.add('show');
        }
    }

    // 新增：隱藏清喉嚨彈出對話框
    function hideThroatClearingPopup() {
        console.log('😊 隱藏清喉嚨提示');
        const popup = document.getElementById('throatClearingPopup');
        const overlay = document.getElementById('popupOverlay');
        
        if (popup && overlay) {
            popup.classList.remove('show');
            overlay.classList.remove('show');
        }
    }

    // 新增：語音播放故事（含當地問候語+打字機效果）
    async function speakStory(storyData) {
        console.log('🎬 正在播放完整語音內容:', storyData);
        
        try {
            // 故事內容已經包含當地語言的問候語
            const fullContent = storyData.story;
            const loadingText = '剛起床，正在清喉嚨，準備朗誦你的甦醒日誌......';

            // 檢查瀏覽器是否支援語音合成
            if (!('speechSynthesis' in window)) {
                console.warn('🔇 此瀏覽器不支援語音合成');
                await startStoryTypewriter(loadingText);
                await new Promise(resolve => setTimeout(resolve, 1500));
                await startStoryTypewriter(fullContent);
                return;
            }
            
            // 在黑色對話框中先打出 loading 文字
            await startStoryTypewriter(loadingText);

            // 停止任何正在播放的語音
            window.speechSynthesis.cancel();

            // 短暫延遲後開始播放
            await new Promise(resolve => setTimeout(resolve, 1500));

            // 創建語音合成實例（播放完整內容）
            const utterance = new SpeechSynthesisUtterance(fullContent);
            
            // 設定語言
            if (storyData.languageCode) {
                utterance.lang = storyData.languageCode;
            }
            
            // 設定語音參數
            utterance.rate = 0.7;  // 稍微慢一點以配合打字機效果
            utterance.pitch = 1.0; // 正常音調
            utterance.volume = 1.0; // 最大音量

            let speechStarted = false;
            let typewriterStarted = false;

            // 語音開始播放時清除 loading 文字並啟動故事打字機效果
            utterance.onstart = () => {
                console.log('🎬 語音播放開始，啟動故事打字機效果');
                console.log('🌍 播放內容:', fullContent);
                
                speechStarted = true;
                if (!typewriterStarted) {
                    typewriterStarted = true;
                    // 清除 loading 文字，顯示故事內容
                    startStoryTypewriter(fullContent);
                }
            };

            // 播放完成的回調
            utterance.onend = () => {
                console.log('🔊 完整語音播放完成');
                hideVoiceLoading();
            };

            utterance.onerror = (error) => {
                console.error('🔇 語音播放錯誤:', error);
                hideVoiceLoading();
                stopTypeWriterEffect();
            };

            // 開始播放完整內容
            window.speechSynthesis.speak(utterance);
            console.log('🎬 開始播放故事');
            
            // 備用機制：如果 3 秒後語音還沒開始，強制啟動打字機效果
            setTimeout(() => {
                if (!speechStarted && !typewriterStarted) {
                    console.warn('⚠️ 語音播放可能被阻止，強制啟動打字機效果');
                    typewriterStarted = true;
                    startStoryTypewriter(fullContent);
                }
            }, 3000);

        } catch (error) {
            console.error('🔇 語音播放失敗:', error);
            hideVoiceLoading();
            stopTypeWriterEffect();
        }
    }

    // 保留原始的語音播放問候語函數（備用）
    async function speakGreeting(greetingData) {
        console.log('🔊 正在播放語音問候:', greetingData);
        
        try {
            // 檢查瀏覽器是否支援語音合成
            if (!('speechSynthesis' in window)) {
                console.warn('🔇 此瀏覽器不支援語音合成');
                return;
            }

            // 停止任何正在播放的語音
            window.speechSynthesis.cancel();

            // 創建語音合成實例
            const utterance = new SpeechSynthesisUtterance(greetingData.greeting);
            
            // 設定語言（如果有提供語言代碼）
            if (greetingData.languageCode) {
                utterance.lang = greetingData.languageCode;
            }
            
            // 設定語音參數
            utterance.rate = 0.8;  // 稍微慢一點
            utterance.pitch = 1.0; // 正常音調
            utterance.volume = 1.0; // 最大音量

            // 開始播放
            window.speechSynthesis.speak(utterance);
            console.log(`🔊 開始播放 ${greetingData.language || '未知語言'} 問候語`);

        } catch (error) {
            console.error('🔇 語音播放失敗:', error);
        }
    }

    // 新增：獲取本地化問候語
    function getLocalizedGreeting(countryCode) {
        const GREETINGS = {
            'zh-TW': '早安！新的一天開始了！',
            'zh-CN': '早上好！新的一天开始了！',
            'en': 'Good morning! A new day begins!',
            'ja': 'おはようございます！',
            'ko': '좋은 아침입니다！',
            'es': '¡Buenos días!',
            'fr': 'Bonjour !',
            'de': 'Guten Morgen!',
            'it': 'Buongiorno!',
            'pt': 'Bom dia!',
            'ru': 'Доброе утро!',
            'ar': 'صباح الخير!',
            'th': 'สวัสดีตอนเช้า!',
            'vi': 'Chào buổi sáng!',
            'hi': 'सुप्रभात!',
            'default': 'Good morning!'
        };
        
        const languageMap = {
            'TW': 'zh-TW', 'CN': 'zh-CN', 'HK': 'zh-TW', 'MO': 'zh-TW',
            'JP': 'ja', 'KR': 'ko', 'ES': 'es', 'MX': 'es', 'AR': 'es',
            'FR': 'fr', 'DE': 'de', 'IT': 'it', 'PT': 'pt', 'BR': 'pt',
            'RU': 'ru', 'SA': 'ar', 'TH': 'th', 'VN': 'vi', 'IN': 'hi',
            'RE': 'fr' // 留尼汪 - 法語
        };
        
        const language = languageMap[countryCode] || 'en';
        return GREETINGS[language] || GREETINGS['default'];
    }

    // 儲存到 Firebase
    async function saveToFirebase(cityData, storyData = null) {
        try {
            if (!db || !auth.currentUser) {
                console.log('⚠️ Firebase 未就緒，跳過儲存');
                return null;
            }

            console.log('📊 開始計算 Day 計數...');
            console.log('📊 查詢用戶:', rawUserDisplayName);

            // 先獲取現有記錄數量
            const { collection, query, where, getDocs, addDoc, updateDoc, doc, serverTimestamp } = window.firebaseSDK;
            const q = query(
                collection(db, 'wakeup_records'),
                where('userId', '==', rawUserDisplayName)
            );
            const querySnapshot = await getDocs(q);
            const existingRecordsCount = querySnapshot.size;
            const currentDay = existingRecordsCount + 1;

            console.log('📊 現有記錄數量:', existingRecordsCount);
            console.log('📊 新的 Day 值:', currentDay);

            // 列出現有記錄
            console.log('📊 現有記錄詳情:');
            querySnapshot.forEach((doc, index) => {
                const data = doc.data();
                console.log(`  記錄 ${index + 1}: Day ${data.day}, 日期: ${data.date}, 城市: ${data.city}`);
            });

            const recordData = {
                userId: rawUserDisplayName,
                displayName: rawUserDisplayName,
                groupName: currentGroupName,
                city: cityData.name,
                country: cityData.country,
                countryIsoCode: cityData.country_iso_code,
                latitude: parseFloat(cityData.latitude),
                longitude: parseFloat(cityData.longitude),
                timezone: cityData.timezone || '',
                localTime: cityData.local_time || '',
                timestamp: serverTimestamp(),
                date: new Date().toISOString().split('T')[0],
                day: currentDay
            };

            // 如果有故事資料，加入記錄中
            if (storyData) {
                recordData.story = storyData.story || '';
                recordData.greeting = storyData.greeting || '';
                recordData.language = storyData.language || '';
                recordData.languageCode = storyData.languageCode || '';
                console.log('📖 包含故事和問候語資料');
            }

            console.log('📊 準備保存的記錄:', recordData);

            // 1. 儲存到 wakeup_records 集合（前端直寫）
            const docRef = await addDoc(collection(db, 'wakeup_records'), recordData);
            console.log('✅ 記錄已儲存至 wakeup_records 集合');
            console.log('✅ 文檔 ID:', docRef.id);
            
            // 儲存文檔 ID 以供後續更新使用
            window.currentRecordId = docRef.id;

            // 2. 🔧 重要：同時調用 /api/save-record API 儲存到 artifacts 集合
            // 這樣 index.html 才能查詢到 future 的資料！
            try {
                console.log('📡 同時儲存到 artifacts 集合，確保 index.html 可查詢...');
                
                // 🔧 檢查故事內容是否有效
                const hasValidStory = storyData && (storyData.story || storyData.greeting);
                console.log('🔍 故事內容檢查:', {
                    hasStoryData: !!storyData,
                    hasStory: !!(storyData && storyData.story),
                    hasGreeting: !!(storyData && storyData.greeting),
                    storyLength: storyData?.story?.length || 0,
                    greetingLength: storyData?.greeting?.length || 0
                });
                
                const apiData = {
                    userDisplayName: rawUserDisplayName,
                    dataIdentifier: rawUserDisplayName,
                    groupName: currentGroupName, // 🔧 確保 artifacts 集合包含 groupName: "Pi"
                    city: cityData.name,
                    country: cityData.country,
                    city_zh: cityData.name, // 可加入中文翻譯邏輯
                    country_zh: cityData.country,
                    country_iso_code: cityData.country_iso_code || '',
                    latitude: parseFloat(cityData.latitude) || 0,
                    longitude: parseFloat(cityData.longitude) || 0,
                    timezone: cityData.timezone || 'UTC',
                    localTime: cityData.local_time || new Date().toLocaleTimeString(),
                    targetUTCOffset: 8, // 台灣時區
                    matchedCityUTCOffset: 8,
                    source: 'raspberry_pi_frontend',
                    translationSource: 'frontend_api',
                    timeMinutes: new Date().getHours() * 60 + new Date().getMinutes(),
                    latitudePreference: parseFloat(cityData.latitude) || 0,
                    latitudeDescription: '',
                    deviceType: 'raspberry_pi_web',
                    story: (storyData && storyData.story) ? storyData.story : '', // 🔧 修復：確實檢查故事內容
                    greeting: (storyData && storyData.greeting) ? storyData.greeting : '', // 🔧 修復：確實檢查問候語內容
                    language: (storyData && storyData.language) ? storyData.language : '',
                    languageCode: (storyData && storyData.languageCode) ? storyData.languageCode : ''
                };

                const apiResponse = await fetch('/api/save-record', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(apiData)
                });

                if (apiResponse.ok) {
                    const apiResult = await apiResponse.json();
                    console.log('✅ 資料已同步到 artifacts 集合，index.html 可查詢');
                    console.log('✅ artifacts ID:', apiResult.historyId);
                } else {
                    console.warn('⚠️ artifacts 同步失敗，但 wakeup_records 已儲存');
                }
            } catch (apiError) {
                console.error('❌ artifacts 同步錯誤:', apiError);
                console.log('⚠️ wakeup_records 已儲存，artifacts 同步失敗不影響主要功能');
            }
            
            // 更新軌跡線
            setTimeout(() => {
                loadAndDrawTrajectory();
            }, 500);

            return docRef.id;

        } catch (error) {
            console.error('❌ 儲存至 Firebase 失敗:', error);
            return null;
        }
    }

    // 新增：更新現有記錄的故事資料（同時更新 wakeup_records 和 artifacts）
    async function updateFirebaseWithStory(storyData) {
        try {
            if (!db || !auth.currentUser || !window.currentRecordId) {
                console.log('⚠️ Firebase 未就緒或沒有記錄 ID，跳過更新');
                console.log('🔍 調試檢查:', {
                    db: !!db,
                    currentUser: !!auth.currentUser,
                    currentRecordId: window.currentRecordId
                });
                return false;
            }

            const { doc, updateDoc } = window.firebaseSDK;
            
            const updateData = {
                story: storyData.story || '',
                greeting: storyData.greeting || '',
                language: storyData.language || '',
                languageCode: storyData.languageCode || ''
            };

            logToBackend('INFO', '📖 [故事更新] 開始更新 Firebase 記錄...');
            logToBackend('INFO', `📖 [故事更新] 記錄ID: ${window.currentRecordId}`);
            logToBackend('INFO', `📖 [故事更新] 故事內容長度: ${updateData.story.length}`);
            
            console.log('📖 [故事更新] 開始更新 Firebase 記錄...');
            console.log('📖 [故事更新] 記錄ID:', window.currentRecordId);
            console.log('📖 [故事更新] 更新資料:', updateData);
            console.log('📖 [故事更新] 故事內容長度:', updateData.story.length);

            // 1. 更新 wakeup_records 集合
            const docRef = doc(db, 'wakeup_records', window.currentRecordId);
            await updateDoc(docRef, updateData);
            
            logToBackend('INFO', '✅ [故事更新] wakeup_records 已更新');
            console.log('✅ [故事更新] wakeup_records 已更新');

            // 2. 同時調用 API 更新 artifacts 集合
            try {
                console.log('📡 [故事更新] 同時更新 artifacts 集合...');
                
                // 從當前城市數據獲取必要資訊
                const cityData = window.currentCityData || {};
                
                const apiData = {
                    userDisplayName: rawUserDisplayName,
                    dataIdentifier: rawUserDisplayName,
                    groupName: currentGroupName,
                    city: cityData.city || 'Unknown City',
                    country: cityData.country || 'Unknown Country',
                    story: updateData.story,
                    greeting: updateData.greeting,
                    language: updateData.language,
                    languageCode: updateData.languageCode,
                    updateExisting: true, // 標記這是更新操作
                    recordId: window.currentRecordId
                };

                const apiResponse = await fetch('/api/save-record', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(apiData)
                });

                if (apiResponse.ok) {
                    logToBackend('INFO', '✅ [故事更新] artifacts 集合也已更新');
                    console.log('✅ [故事更新] artifacts 集合也已更新');
                } else {
                    logToBackend('WARN', '⚠️ [故事更新] artifacts 更新失敗，但 wakeup_records 已更新');
                    console.warn('⚠️ [故事更新] artifacts 更新失敗，但 wakeup_records 已更新');
                }
            } catch (apiError) {
                logToBackend('ERROR', '❌ [故事更新] artifacts 更新錯誤', apiError.message);
                console.error('❌ [故事更新] artifacts 更新錯誤:', apiError);
            }
            
            logToBackend('INFO', '✅ [故事更新] 故事資料更新完成');
            console.log('✅ [故事更新] 故事資料更新完成');
            return true;

        } catch (error) {
            console.error('❌ [故事更新] 更新 Firebase 故事資料失敗:', error);
            return false;
        }
    }

    // 載入歷史記錄
    async function loadHistory() {
        try {
            if (!db) {
                console.log('⚠️ Firebase 資料庫未初始化');
                return;
            }
            
            if (!auth.currentUser) {
                console.log('⚠️ 使用者未認證，跳過載入歷史記錄');
                return;
            }

            refreshHistoryButton.disabled = true;
            refreshHistoryButton.textContent = '載入中...';
            console.log('📚 載入歷史記錄，使用者:', rawUserDisplayName);

            // 簡化查詢，避免權限問題
            const q = query(
                collection(db, 'wakeup_records'),
                where('userId', '==', rawUserDisplayName),
                limit(10)
            );

            const querySnapshot = await getDocs(q);
            
            // 清空列表
            historyListUl.innerHTML = '';

            // 清空地圖標記
            if (historyMarkerLayerGroup) {
                historyMarkerLayerGroup.clearLayers();
            }

            querySnapshot.forEach((doc) => {
                const data = doc.data();
                
                // 添加到列表
                const li = document.createElement('li');
                li.innerHTML = `
                    <strong>${data.city}, ${data.country}</strong><br>
                    <small>${data.date} | ${data.localTime || '時間未知'}</small>
                `;
                historyListUl.appendChild(li);

                // 添加到地圖
                if (historyMarkerLayerGroup && data.latitude && data.longitude) {
                    const marker = L.marker([data.latitude, data.longitude])
                        .bindPopup(`${data.city}, ${data.country}<br>${data.date}`)
                        .addTo(historyMarkerLayerGroup);
                }
            });

            historyDebugInfoSmall.textContent = `載入了 ${querySnapshot.size} 筆記錄`;

        } catch (error) {
            console.error('載入歷史記錄失敗:', error);
            historyDebugInfoSmall.textContent = '載入失敗';
        } finally {
            refreshHistoryButton.disabled = false;
            refreshHistoryButton.textContent = '刷新記錄';
        }
    }

    // 載入全球地圖
    async function loadGlobalMap() {
        try {
            if (!db) {
                console.log('⚠️ Firebase 資料庫未初始化');
                return;
            }
            
            if (!auth.currentUser) {
                console.log('⚠️ 使用者未認證，跳過載入全球地圖');
                return;
            }

            refreshGlobalMapButton.disabled = true;
            refreshGlobalMapButton.textContent = '載入中...';

            const selectedDate = globalDateInput.value || new Date().toISOString().split('T')[0];
            console.log('🌍 載入全球地圖，日期:', selectedDate);
            
            // 簡化查詢，避免權限問題
            let q = query(
                collection(db, 'wakeup_records'),
                where('date', '==', selectedDate),
                limit(50)  // 減少限制數量
            );

            const querySnapshot = await getDocs(q);
            
            // 清空地圖標記
            if (globalMarkerLayerGroup) {
                globalMarkerLayerGroup.clearLayers();
            }

            let recordCount = 0;
            querySnapshot.forEach((doc) => {
                const data = doc.data();
                
                if (data.latitude && data.longitude) {
                    const marker = L.marker([data.latitude, data.longitude])
                        .bindPopup(`
                            <strong>${data.displayName || data.userId}</strong><br>
                            ${data.city}, ${data.country}<br>
                            ${data.localTime || '時間未知'}
                        `)
                        .addTo(globalMarkerLayerGroup);
                    recordCount++;
                }
            });

            globalTodayDebugInfoSmall.textContent = `${selectedDate} 共 ${recordCount} 個甦醒點`;

        } catch (error) {
            console.error('載入全球地圖失敗:', error);
            globalTodayDebugInfoSmall.textContent = '載入失敗';
        } finally {
            refreshGlobalMapButton.disabled = false;
            refreshGlobalMapButton.textContent = '查詢';
        }
    }

    // 舊的 initResultMap 函數已移除 - 使用 initMainInteractiveMap

    // 格式化日期
    function formatWakeupDate(date) {
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];
        
        const dayName = days[date.getDay()];
        const month = months[date.getMonth()];
        const day = date.getDate().toString().padStart(2, '0');
        
        return `${month}/${day} ${dayName}`;
    }

// 更新結果數據 (移到全域作用域)
function updateResultData(data) {
        // 更新天數
        const dayNumberEl = document.getElementById('dayNumber');
        if (dayNumberEl) {
            // 優先使用提供的 day 值
            if (data.day) {
                console.log('📊 updateResultData: 使用提供的 day 值:', data.day);
                dayNumberEl.textContent = data.day;
            } else {
                // 如果沒有提供 day，從本地 Day 計數器獲取
                console.log('📊 updateResultData: 沒有提供 day 值，使用本地計數');
                // 使用預設 Day 計數 1
                console.log('📊 updateResultData: 沒有提供 day 值，使用預設值 1');
                dayNumberEl.textContent = '1';
            }
        }

        // 更新日期
        const wakeupDateEl = document.getElementById('wakeupDate');
        if (wakeupDateEl) {
            const currentDate = new Date();
            const month = String(currentDate.getMonth() + 1).padStart(2, '0');
            const day = String(currentDate.getDate()).padStart(2, '0');
            const year = currentDate.getFullYear();
            const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][currentDate.getDay()];
            wakeupDateEl.textContent = `${month}/${day}/${year} ${weekday}`;
        }

        // 更新當地問候語
        const localGreetingEl = document.getElementById('localGreeting');
        if (localGreetingEl && data.greeting) {
            let language = '當地語言';
            let greetingText = data.greeting;
            if (data.language) {
                language = data.language;
            } else {
                const languageMatch = data.greeting.match(/\((.*?)\)/);
                if (languageMatch) {
                    language = languageMatch[1];
                    greetingText = data.greeting.replace(/\s*\([^)]*\)/g, '').trim();
                }
            }
            localGreetingEl.textContent = `${greetingText.toUpperCase()} (${language})`;
        }

        // 更新城市名稱
        const cityNameEl = document.getElementById('cityName');
        if (cityNameEl) {
            cityNameEl.textContent = data.city || 'Unknown City';
        }

        // 更新國家名稱和國旗
        const countryNameEl = document.getElementById('countryName');
        const countryFlagEl = document.getElementById('countryFlag');
        if (countryNameEl) {
            countryNameEl.textContent = data.country || 'Unknown Country';
        }
        updateCountryFlag(countryFlagEl, data.country, data.countryCode);

        // 更新座標
        if (data.latitude && data.longitude) {
            const coordinatesEl = document.getElementById('coordinates');
            if (coordinatesEl) {
                coordinatesEl.textContent = `${data.latitude.toFixed(4)}, ${data.longitude.toFixed(4)}`;
            }
            
            // 🔧 不在這裡初始化地圖，統一在 結果地圖中處理
            console.log('🗺️ 座標已更新，等待結果地圖初始化...');
        }
        
        // 🔧 修復：不清空故事文字，保持 piStoryReady 事件處理器設置的故事內容
        // 確保故事文字區域存在，但不清空內容
        const storyTextEl = document.getElementById('storyText');
        if (storyTextEl) {
            // 移除清空文字的代碼，保持現有故事內容
            // storyTextEl.textContent = '';
            storyTextEl.classList.remove('typing', 'completed');
            console.log('✅ 故事文字元素已找到，保持現有內容');
        } else {
            console.error('❌ 找不到故事文字元素 #storyText');
        }

        // 🎵 檢查是否已有語音故事，避免覆蓋
        console.log('🎵 [同步] 檢查是否已有語音故事...');
        
        // 檢查全域標記
        if (window.voiceStoryDisplayed) {
            console.log('✅ [同步] 全域標記顯示已有語音故事，跳過重新生成');
            return;
        }
        
        const storyEl = document.getElementById('storyText');
        if (storyEl) {
            const currentText = storyEl.textContent;
            const hasVoiceStory = currentText && 
                !currentText.includes('正在生成') && 
                !currentText.includes('正在清喉嚨') && 
                !currentText.includes('剛起床') &&
                !currentText.includes('Good Morning! 歡迎使用') &&
                currentText.length > 30;
            
            console.log('🎵 [同步] 故事檢查:', {
                當前文字長度: currentText?.length || 0,
                是否有語音故事: hasVoiceStory,
                全域標記: !!window.voiceStoryDisplayed,
                當前內容預覽: currentText?.substring(0, 50) + '...'
            });
            
            if (hasVoiceStory) {
                console.log('✅ [同步] 已有語音故事，跳過重新生成');
                window.voiceStoryDisplayed = true; // 設置標記
                return;
            }
            
            storyEl.textContent = '正在生成與語音同步的故事...';
            console.log('🎵 [同步] 沒有語音故事，開始生成新故事');
            
            // 立即調用generatePiStory API
            setTimeout(async () => {
                try {
                    console.log('🎵 [同步] 調用generatePiStory API...');
                    const response = await fetch('/api/generatePiStory', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            city: data.city || 'Unknown City',
                            country: data.country || 'Unknown Country'
                        })
                    });

                    if (response.ok) {
                        const result = await response.json();
                        if (result.story) {
                            console.log('✅ [同步] generatePiStory成功，故事內容:', result.story);
                            
                            // 直接開始打字機效果
                            if (window.startStoryTypewriter) {
                                console.log('🎬 [同步] 開始打字機效果...');
                                startStoryTypewriter(result.story);
                            } else {
                                console.error('❌ [同步] startStoryTypewriter函數不存在');
                                storyEl.textContent = result.story;
                            }
                            return;
                        }
                    }
                    
                    console.log('⚠️ [同步] API失敗，使用備案故事');
                    throw new Error('API失敗');
                    
                } catch (error) {
                    console.error('❌ [同步] generatePiStory失敗:', error);
                    
                    // 備案：簡單故事
                    const backupStory = `今天的你在${data.country || '未知國度'}的${data.city || '未知城市'}醒來。這是一個充滿希望的新開始！`;
                    console.log('📖 [同步] 使用備案故事:', backupStory);
                    
                    if (window.startStoryTypewriter) {
                        startStoryTypewriter(backupStory);
                    } else {
                        storyEl.textContent = backupStory;
                    }
                }
            }, 500);
        }
    }

    // 打字機效果相關變數
    let typewriterTimer = null;
    let currentStoryText = '';

    // 打字機效果函數
    function typeWriterEffect(text, element, speed = 80) {
        return new Promise((resolve) => {
            // 清除之前的計時器
            if (typewriterTimer) {
                clearTimeout(typewriterTimer);
            }
            
            // 清空元素內容並添加打字狀態
            element.textContent = '';
            element.classList.add('typing');
            element.classList.remove('completed');
            
            let index = 0;
            
            function typeNextChar() {
                if (index < text.length) {
                    element.textContent += text.charAt(index);
                    index++;
                    typewriterTimer = setTimeout(typeNextChar, speed);
                } else {
                    // 打字完成，移除光標並添加完成效果
                    element.classList.remove('typing');
                    element.classList.add('completed');
                    resolve(); // 打字完成
                }
            }
            
            // 開始打字
            typeNextChar();
        });
    }

    // 停止打字機效果
    function stopTypeWriterEffect() {
        if (typewriterTimer) {
            clearTimeout(typewriterTimer);
            typewriterTimer = null;
        }
        
        // 移除打字狀態的 CSS 類
        const storyTextEl = document.getElementById('storyText');
        if (storyTextEl) {
            storyTextEl.classList.remove('typing');
            storyTextEl.classList.remove('completed');
            storyTextEl.textContent = ''; // 清空文字
        }
    }

    // 計算語音播放時間 (估算)
    function estimateSpeechDuration(text) {
        // 使用 0.7 的語音速度，估算實際播放時間
        const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
        const englishWords = (text.match(/[a-zA-Z]+/g) || []).length;
        const punctuation = (text.match(/[，。！？、；：]/g) || []).length;
        
        // 中文：每字約 400ms (較慢語速)，英文：每詞約 500ms，標點符號：每個 200ms 暫停
        const baseDuration = (chineseChars * 400) + (englishWords * 500) + (punctuation * 200);
        
        // 考慮 0.7 的語音速度
        const adjustedDuration = baseDuration / 0.7;
        
        // 最少 3 秒，最多 40 秒
        return Math.max(3000, Math.min(40000, adjustedDuration));
    }

    // 開始語音播放時的打字機效果 - 增強版本
    function fitResultStory(text) {
        const panel = document.querySelector('#resultState.active .result-info-panel');
        const story = panel?.querySelector('#storyText');
        if (!story || !panel.clientHeight) return;

        const visibleText = story.textContent;
        if (typeof text === 'string') story.textContent = text;
        story.style.removeProperty('--pi-story-size');
        story.style.removeProperty('--pi-story-leading');

        if (panel.scrollHeight > panel.clientHeight) {
            story.style.setProperty('--pi-story-leading', '1.4');
            let low = 1;
            let high = 16;
            while (low < high) {
                const size = Math.ceil((low + high) / 2);
                story.style.setProperty('--pi-story-size', size + 'px');
                if (panel.scrollHeight <= panel.clientHeight) low = size;
                else high = size - 1;
            }
            story.style.setProperty('--pi-story-size', low + 'px');
        }

        if (typeof text === 'string') story.textContent = visibleText;
    }

    function startStoryTypewriter(storyText) {
        console.log('🎬 startStoryTypewriter 被調用，故事內容:', storyText);
        
        const storyTextEl = document.getElementById('storyText');
        console.log('🎬 找到故事文字元素:', !!storyTextEl);
        
        if (!storyTextEl) {
            console.error('❌ 找不到 #storyText 元素');
            return Promise.resolve();
        }
        
        if (!storyText || storyText.trim() === '') {
            console.error('❌ 故事文字為空或未定義');
            storyTextEl.textContent = '故事內容載入中...';
            return Promise.resolve();
        }
        
        // 清除任何測試內容
        storyTextEl.style.display = 'block';
        storyTextEl.style.visibility = 'visible';
        
        // 儲存當前故事文字
        currentStoryText = storyText;
        fitResultStory(storyText);
        
        // 使用固定的打字速度，讓效果更明顯
        const typeSpeed = 80; // 較快的打字速度
        
        console.log(`🎬 開始打字機效果 - 文字長度: ${storyText.length}, 打字速度: ${typeSpeed}ms/字`);
        console.log(`🎬 故事內容預覽: "${storyText.substring(0, 50)}..."`);
        
        // 開始打字機效果
        return typeWriterEffect(storyText, storyTextEl, typeSpeed);
    }

    // 暴露 startStoryTypewriter 函數到全域作用域
    window.startStoryTypewriter = startStoryTypewriter;

    // 根據國家代碼獲取對應的語言代碼
    function getLanguageCodeFromCountry(countryCode) {
        // 國家代碼到語言代碼的映射
        const countryToLanguage = {
            // 亞洲
            'CN': 'zh-CN',      // 中國 - 簡體中文
            'TW': 'zh-TW',      // 台灣 - 繁體中文
            'HK': 'zh-HK',      // 香港 - 繁體中文
            'JP': 'ja-JP',      // 日本 - 日語
            'KR': 'ko-KR',      // 韓國 - 韓語
            'TH': 'th-TH',      // 泰國 - 泰語
            'VN': 'vi-VN',      // 越南 - 越南語
            'IN': 'hi-IN',      // 印度 - 印地語
            'ID': 'id-ID',      // 印尼 - 印尼語
            'MY': 'ms-MY',      // 馬來西亞 - 馬來語
            'SG': 'en-SG',      // 新加坡 - 英語
            'PH': 'en-PH',      // 菲律賓 - 英語
            
            // 歐洲
            'GB': 'en-GB',      // 英國 - 英語
            'IE': 'en-IE',      // 愛爾蘭 - 英語
            'FR': 'fr-FR',      // 法國 - 法語
            'DE': 'de-DE',      // 德國 - 德語
            'IT': 'it-IT',      // 義大利 - 義大利語
            'ES': 'es-ES',      // 西班牙 - 西班牙語
            'PT': 'pt-PT',      // 葡萄牙 - 葡萄牙語
            'NL': 'nl-NL',      // 荷蘭 - 荷蘭語
            'BE': 'nl-BE',      // 比利時 - 荷蘭語
            'CH': 'de-CH',      // 瑞士 - 德語
            'AT': 'de-AT',      // 奧地利 - 德語
            'SE': 'sv-SE',      // 瑞典 - 瑞典語
            'NO': 'nb-NO',      // 挪威 - 挪威語
            'DK': 'da-DK',      // 丹麥 - 丹麥語
            'FI': 'fi-FI',      // 芬蘭 - 芬蘭語
            'RU': 'ru-RU',      // 俄羅斯 - 俄語
            'PL': 'pl-PL',      // 波蘭 - 波蘭語
            'CZ': 'cs-CZ',      // 捷克 - 捷克語
            'HU': 'hu-HU',      // 匈牙利 - 匈牙利語
            'GR': 'el-GR',      // 希臘 - 希臘語
            
            // 美洲
            'US': 'en-US',      // 美國 - 英語
            'CA': 'en-CA',      // 加拿大 - 英語
            'MX': 'es-MX',      // 墨西哥 - 西班牙語
            'BR': 'pt-BR',      // 巴西 - 葡萄牙語
            'AR': 'es-AR',      // 阿根廷 - 西班牙語
            'CL': 'es-CL',      // 智利 - 西班牙語
            'CO': 'es-CO',      // 哥倫比亞 - 西班牙語
            'PE': 'es-PE',      // 秘魯 - 西班牙語
            
            // 大洋洲
            'AU': 'en-AU',      // 澳洲 - 英語
            'NZ': 'en-NZ',      // 紐西蘭 - 英語
            
            // 非洲
            'ZA': 'en-ZA',      // 南非 - 英語
            'EG': 'ar-EG',      // 埃及 - 阿拉伯語
            'MA': 'ar-MA',      // 摩洛哥 - 阿拉伯語
            
            // 中東
            'AE': 'ar-AE',      // 阿聯酋 - 阿拉伯語
            'SA': 'ar-SA',      // 沙烏地阿拉伯 - 阿拉伯語
            'IL': 'he-IL',      // 以色列 - 希伯來語
            'TR': 'tr-TR',      // 土耳其 - 土耳其語
        };
        
        // 獲取對應的語言代碼
        const languageCode = countryToLanguage[countryCode?.toUpperCase()];
        
        // 如果找不到對應的語言代碼，根據地區返回默認值
        if (!languageCode) {
            console.warn(`🌍 未找到國家代碼 ${countryCode} 的語言映射，使用英語作為默認`);
            return 'en-US'; // 默認使用美式英語
        }
        
        console.log(`🌍 國家 ${countryCode} 對應語言代碼: ${languageCode}`);
        return languageCode;
    }

    // 設定事件監聽器
    function setupEventListeners() {
        console.log('🎧 設定事件監聽器...');
        
        if (setUserNameButton) {
            setUserNameButton.addEventListener('click', () => {
                console.log('🔘 載入資料按鈕被點擊');
                loadUserData();
            });
            console.log('✅ 載入資料按鈕事件已設定');
        } else {
            console.error('❌ setUserNameButton 未找到，無法設定事件');
        }

        if (findCityButton) {
            findCityButton.addEventListener('click', () => {
                console.log('🔘 開始這一天按鈕被點擊');
                startTheDay();
            });
            console.log('✅ 開始這一天按鈕事件已設定');
        } else {
            console.error('❌ findCityButton 未找到，無法設定事件');
        }

        if (refreshHistoryButton) {
            refreshHistoryButton.addEventListener('click', loadHistory);
            console.log('✅ 刷新歷史按鈕事件已設定');
        }

        if (refreshGlobalMapButton) {
            refreshGlobalMapButton.addEventListener('click', loadGlobalMap);
            console.log('✅ 刷新全球地圖按鈕事件已設定');
        }

        // 設定清喉嚨對話框點擊關閉事件
        const popupOverlay = document.getElementById('popupOverlay');
        if (popupOverlay) {
            popupOverlay.addEventListener('click', () => {
                console.log('🔘 點擊遮罩關閉清喉嚨提示');
                hideThroatClearingPopup();
                        });
            console.log('✅ 清喉嚨對話框點擊事件已設定');
        }
        

    }

    // 初始化
    initializeTabButtons();
    setupEventListeners();
    
    // 設定今天的日期
    if (globalDateInput) {
        globalDateInput.value = new Date().toISOString().split('T')[0];
    }

    // 不再需要 Firebase 認證，直接初始化使用者與狀態
    updateConnectionStatus(true);
    if (currentState === 'waiting' || !currentState) {
        console.log('🔧 設定初始等待狀態');
        setState('waiting');
    }
    console.log('🤖 自動載入使用者資料...');
    loadUserData();
    window.startTheDay = startTheDay;
    window.setState = setState;
    console.log('✅ 全域函數已設定');

    console.log('🎉 Raspberry Pi 甦醒地圖初始化完成');
    
    // 檢查故事文字元素是否正確載入
    setTimeout(() => {
        const storyTextEl = document.getElementById('storyText');
        if (storyTextEl) {
            console.log('✅ 故事文字元素檢查通過');
            storyTextEl.style.display = 'block';
            storyTextEl.style.visibility = 'visible';
        } else {
            console.error('❌ 初始化後仍找不到故事文字元素');
        }
    }, 1000);

// 錯誤處理
window.addEventListener('error', (event) => {
    console.error('🚨 全域錯誤:', event.error);
});

// 載入狀態指示
document.addEventListener('DOMContentLoaded', () => {
    console.log('📄 DOM 載入完成，等待初始化...');
    
    // 🔧 首先確保初始狀態正確
    ensureInitialState();
    const waiting = document.getElementById('waitingState');
    if (waiting) waiting.style.visibility = 'hidden';
    const showWaitingIfNeeded = () => {
        if (waiting) waiting.style.removeProperty('visibility');
    };
    const restoreTimeout = setTimeout(showWaitingIfNeeded, 5000);
    void syncJourneyEvent().finally(() => {
        clearTimeout(restoreTimeout);
        showWaitingIfNeeded();
    });
    setInterval(syncJourneyEvent, 15000);
    
    console.log('🔍 初始狀態檢查:', {
        startTheDayFunction: typeof window.startTheDay,
        currentState: window.currentState
    });
    
    // 初始化背景地圖
    setTimeout(() => {
        console.log('🗺️ 初始化背景地圖...');
        try {
            if (!mainInteractiveMap) initMainInteractiveMap();
            console.log('✅ 背景地圖初始化成功');
        } catch (error) {
            console.error('❌ 背景地圖初始化失敗:', error);
        }
    }, 500);
    
    // 添加點擊測試功能
    setTimeout(() => {
        const testButton = document.getElementById('findCityButton');
        if (testButton) {
            console.log('🧪 測試：findCityButton 找到了');
            console.log('🧪 測試：disabled 狀態:', testButton.disabled);
            console.log('🧪 測試：文字內容:', testButton.textContent);
        } else {
            console.log('🧪 測試：findCityButton 未找到');
        }
        
        console.log('🧪 Notion 相關狀態檢查完成');
    }, 1000);
}); 

// 舊的地圖初始化函數已移除 - 現在只使用一個主要互動地圖 

// 初始化主要互動地圖 (唯一地圖實例)
function initMainInteractiveMap(lat, lon, city, country) {
    try {
        // 確保容器存在和可見
        const mapContainer = document.getElementById('mainMapContainer');
        if (!mapContainer) {
            console.error('❌ 找不到地圖容器元素');
            return;
        }
        
        // 🔧 地圖容器使用 position: fixed，offsetParent 為 null 是正常的
        console.log('🗺️ 地圖容器狀態:', {
            width: mapContainer.offsetWidth,
            height: mapContainer.offsetHeight,
            display: getComputedStyle(mapContainer).display,
            position: getComputedStyle(mapContainer).position
        });

        // 如果地圖已存在，直接更新位置
        if (mainInteractiveMap) {
            console.log('🗺️ 重用現有地圖實例，更新位置');
            
            // 🔧 重新計算地圖尺寸，防止DOM變化導致的尺寸問題
            try {
                mainInteractiveMap.invalidateSize();
                mainInteractiveMap.setView([lat || 20, (lon || 0) - 3], 3);
                console.log('✅ 地圖位置和尺寸已更新');
            } catch (e) {
                console.warn('⚠️ 地圖更新失敗:', e);
            }
            return;
        }
        
        // 檢查容器是否已經被 Leaflet 使用
        if (mapContainer._leaflet_id) {
            console.log('🗺️ 地圖容器已被使用，清理後重新初始化');
            mapContainer._leaflet_id = null;
            mapContainer.innerHTML = '';
        }
        
        // 創建新的地圖實例
        console.log('🗺️ 創建新的地圖實例');
        // Keep tile gaps close to the map palette on the Pi display.
        mapContainer.style.backgroundColor = '#dfdfdc';
        mainInteractiveMap = L.map('mainMapContainer', {
            fadeAnimation: false,
            zoomAnimation: false,
            center: [lat || 20, (lon || 0) - 3],
            zoom: 3,
            zoomControl: false,
            scrollWheelZoom: true,
            doubleClickZoom: true,
            boxZoom: true,
            keyboard: true,
            dragging: true,
            tap: true,
            touchZoom: true
        });
        
        // 添加地圖瓦片 (灰黃配色)
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '',
            updateWhenIdle: true,
            keepBuffer: 4,
        }).addTo(mainInteractiveMap);
        
        // 🔧 強制重新計算地圖尺寸，防止 offsetWidth 錯誤
        setTimeout(() => {
            if (mainInteractiveMap) {
                try {
                    mainInteractiveMap.invalidateSize();
                    console.log('✅ 地圖尺寸已重新計算');
                } catch (e) {
                    console.warn('⚠️ 地圖尺寸重新計算失敗:', e);
                }
            }
        }, 100);
        
        // 初始化軌跡線圖層
        if (trajectoryLayer) {
            mainInteractiveMap.removeLayer(trajectoryLayer);
        }
        trajectoryLayer = L.layerGroup().addTo(mainInteractiveMap);
        
    } catch (error) {
        console.error('❌ 地圖初始化失敗:', error);
        // 如果失敗，清理容器狀態
        const mapContainer = document.getElementById('mainMapContainer');
        if (mapContainer && mapContainer._leaflet_id) {
            mapContainer._leaflet_id = null;
            mapContainer.innerHTML = '';
        }
        // 重置地圖變數
        mainInteractiveMap = null;
    }
    
    // 今日標記在結果畫面繪製
    
    // 隱藏版權信息
    mainInteractiveMap.attributionControl.setPrefix('');
    
    // 更新坐標顯示
    if (lat && lon) {
        const coordinateEl = document.getElementById('coordinates');
        if (coordinateEl) {
            coordinateEl.textContent = `${lat.toFixed(3)}, ${lon.toFixed(3)}`;
        }
    }
    
    // 初始化縮放按鈕功能 - 增加重試確保成功
    setTimeout(() => {
        if (typeof window.initCustomZoomControls === 'function') {
            window.initCustomZoomControls();
        } else {
            console.warn('⚠️ initCustomZoomControls 函數未找到');
        }
        // 再次確保按鈕可見和可點擊
        const zoomControls = document.querySelector('.map-zoom-controls');
        if (zoomControls) {
            zoomControls.style.cssText = `
                position: fixed !important;
                top: 20px !important;
                right: 20px !important;
                z-index: 9999999 !important;
                pointer-events: auto !important;
                display: flex !important;
                flex-direction: column !important;
                gap: 10px !important;
            `;
        }
    }, 100);
    
    void showHistoryOverview();
}

async function fetchNotionRecords(params = {}) {
    const query = new URLSearchParams();
    if (params.userName) query.set('userName', params.userName);
    if (params.date) query.set('date', params.date);
    if (params.limit) query.set('limit', String(params.limit));
    const response = await fetch(`/api/notion-records?${query.toString()}`);
    if (!response.ok) {
        throw new Error(`Notion query failed: ${response.status}`);
    }
    return response.json();
}

function normalizeNotionRecord(record) {
    return {
        pageId: record.pageId || '',
        userName: record.userName || '',
        city: record.city || '',
        country: record.country || '',
        city_zh: record.city_zh || '',
        country_zh: record.country_zh || '',
        greeting: record.greeting || '',
        story: record.story || '',
        story_zh: record.story_zh || '',
        recordedAtDate: record.recordedAtDate || '',
        recordedAt: record.recordedAt || '',
        localTime: record.localTime || '',
        longtitude: typeof record.longtitude === 'number' ? record.longtitude : parseFloat(record.longtitude || 0) || 0,
        latitude: typeof record.latitude === 'number' ? record.latitude : parseFloat(record.latitude || 0) || 0
    };
}

// 載入並繪製軌跡線
async function loadAndDrawTrajectory() {
    try {
        // 檢查必要條件
        if (!db) {
            console.log('⚠️ Firebase 資料庫未初始化，跳過軌跡線載入');
            return;
        }
        
        if (!mainInteractiveMap) {
            console.log('⚠️ 地圖未初始化，跳過軌跡線載入');
            return;
        }
        
        console.log('🗺️ 開始載入軌跡線數據...');
        
        // 確保軌跡圖層存在
        if (!trajectoryLayer) {
            console.log('🗺️ 創建新的軌跡圖層');
            trajectoryLayer = L.layerGroup().addTo(mainInteractiveMap);
        }
        
        // 讀取當前用戶的歷史記錄
        const { collection, query, where, getDocs } = window.firebaseSDK;
        const q = query(
            collection(db, 'wakeup_records'),
            where('userId', '==', rawUserDisplayName)
        );
        
        const querySnapshot = await getDocs(q);
        trajectoryData = [];
        
        // 收集所有有效的軌跡點
        querySnapshot.forEach((doc) => {
            const data = doc.data();
            if (data.latitude && data.longitude) {
                trajectoryData.push({
                    lat: data.latitude,
                    lng: data.longitude,
                    city: data.city,
                    country: data.country,
                    date: data.date,
                    day: data.day || trajectoryData.length + 1,
                    timestamp: data.timestamp
                });
            }
        });
        
        // 按時間排序
        trajectoryData.sort((a, b) => {
            const timeA = a.timestamp?.toMillis?.() || 0;
            const timeB = b.timestamp?.toMillis?.() || 0;
            return timeA - timeB;
        });
        
        // 更新 Day 編號
        trajectoryData.forEach((point, index) => {
            point.day = index + 1;
        });
        
        console.log(`📍 載入了 ${trajectoryData.length} 個軌跡點`);
        
        if (trajectoryData.length === 0) {
            console.log('⚠️ 沒有找到軌跡數據，可能原因:');
            console.log('  1. 尚未按過實體按鈕記錄甦醒位置');
            console.log('  2. 用戶名不匹配 (當前:', rawUserDisplayName, ')');
            console.log('  3. Firebase數據尚未同步');
            return;
        }
        
        // 繪製軌跡線
        drawTrajectoryLine();
        
    } catch (error) {
        console.error('❌ 載入軌跡線失敗:', error);
    }
}

// 繪製軌跡線
function drawTrajectoryLine() {
    try {
        // 檢查必要條件
        if (!trajectoryLayer || !mainInteractiveMap) {
            console.log('⚠️ 地圖或軌跡圖層未初始化');
            return;
        }
        
        if (!trajectoryData || !Array.isArray(trajectoryData)) {
            console.log('⚠️ 軌跡數據未初始化或格式錯誤');
            return;
        }
        
        console.log('🗺️ 開始繪製軌跡線...');
        
        // 清除現有軌跡線
        trajectoryLayer.clearLayers();
        
        // 如果有2個或以上的點，繪製軌跡線
        if (trajectoryData.length >= 2) {
            // 準備軌跡點座標
            const latlngs = trajectoryData.map(point => [point.lat, point.lng]);
            
            // 創建舊軌跡線 (除了最後一段)
            if (latlngs.length > 2) {
                const oldLatlngs = latlngs.slice(0, -1);
                const oldTrajectoryLine = L.polyline(oldLatlngs, {
                    className: 'trajectory-line',
                    color: '#999999',
                    weight: 2,
                    opacity: 0.6,
                    dashArray: '5, 5',
                    zIndexOffset: 100
                }).addTo(trajectoryLayer);
            }
            
            // 創建最新軌跡線 (最後一段)
            if (latlngs.length >= 2) {
                const lastTwoPoints = latlngs.slice(-2);
                const currentTrajectoryLine = L.polyline(lastTwoPoints, {
                    className: 'trajectory-line current',
                    color: '#FF4B4B',
                    weight: 3,
                    opacity: 0.8,
                    zIndexOffset: 200
                }).addTo(trajectoryLayer);
        }
        
        console.log(`🗺️ 軌跡線已繪製，連接 ${trajectoryData.length} 個點`);
    } else {
        console.log('📍 軌跡點少於2個，只顯示Day標記，不繪製連線');
    }
    
    // 添加軌跡點標記
    trajectoryData.forEach((point, index) => {
        const isCurrentLocation = index === trajectoryData.length - 1;
        
        // 創建自定義圖標 (顯示Day數字)
        const customIcon = L.divIcon({
            className: `trajectory-marker${isCurrentLocation ? ' current-location' : ''}`,
            html: `<div class="trajectory-day">Day ${point.day}</div>`,
            iconSize: [60, 24],
            iconAnchor: [30, 12]
        });
        
        const marker = L.marker([point.lat, point.lng], {
            icon: customIcon
        }).addTo(trajectoryLayer);
        
        // 點擊顯示城市和國家名字
        marker.bindPopup(`
            <div style="text-align: center; font-family: 'Press Start 2P', monospace; font-size: 12px;">
                <strong style="color: #000000;">Day ${point.day}</strong><br>
                <span style="color: #333333; font-size: 14px;">${point.city || '未知城市'}</span><br>
                <span style="color: #666666; font-size: 12px;">${point.country || '未知國家'}</span><br>
                <small style="color: #999999; font-size: 10px;">${point.date || ''}</small>
            </div>
        `, {
            offset: [0, -12],
            maxWidth: 200,
            className: 'trajectory-popup'
        });
    });
    
    console.log(`🗺️ 軌跡標記繪製完成，包含 ${trajectoryData.length} 個點`);
    
    } catch (error) {
        console.error('❌ 軌跡線繪製失敗:', error);
    }
}

// Debug function for checking trajectory status
window.checkTrajectory = function() {
    console.log('🔍 軌跡線狀態檢查:');
    console.log('當前用戶名:', rawUserDisplayName);
    console.log('軌跡數據點數:', trajectoryData.length);
    console.log('軌跡數據:', trajectoryData);
    console.log('軌跡圖層是否存在:', !!trajectoryLayer);
    console.log('主地圖是否存在:', !!mainInteractiveMap);
    console.log('Firebase資料庫是否就緒:', !!db);
    
    if (trajectoryData.length > 0) {
        console.log('✅ 軌跡數據正常');
        console.log('軌跡點詳情:');
        trajectoryData.forEach((point, index) => {
            console.log(`  Day ${point.day}: ${point.city}, ${point.country} (${point.date})`);
        });
    } else {
        console.log('❌ 沒有軌跡數據');
        console.log('💡 請嘗試按下實體按鈕記錄甦醒位置');
    }
    
    // 手動重新載入軌跡線
    console.log('🔄 手動重新載入軌跡線...');
    loadAndDrawTrajectory();
};

// Debug functions removed for production

// Debug functions removed for production

// ... existing code ...

    async function fetchAwakeningHistory() {
        const user = getConfiguredUserName().trim().toLowerCase();
        if (awakeningHistory?.user === user && Date.now() < awakeningHistory.expiresAt) {
            return awakeningHistory.records;
        }
        if (awakeningHistoryRequest?.user === user) return awakeningHistoryRequest.pending;

        const pending = (async () => {
            const response = await fetch('/api/result-awakenings', {signal: AbortSignal.timeout(8000)});
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const payload = await response.json();
            if (!Array.isArray(payload)) throw new Error('無效的甦醒紀錄');
            const records = payload.filter(record => record.userName?.trim().toLowerCase() === user);
            awakeningHistory = {user, records, expiresAt: Date.now() + 30_000};
            return records;
        })();
        awakeningHistoryRequest = {user, pending};
        try {
            return await pending;
        } finally {
            if (awakeningHistoryRequest?.pending === pending) awakeningHistoryRequest = null;
        }
    }

    function getOverviewPoints(records, before = Infinity) {
        return records.map(record => ({
            lat: record.latitude,
            lng: record.longitude,
            time: Date.parse(record.wakePressedAt || record.recordedAtDate || record.recordedAt),
        })).filter(point => Number.isFinite(point.lat) && Number.isFinite(point.lng) && point.time < before)
            .sort((a, b) => a.time - b.time);
    }

    function getOverviewSegments(points) {
        const segments = [];
        for (let index = 1; index < points.length; index += 1) {
            const from = points[index - 1];
            const to = points[index];
            const delta = to.lng - from.lng;
            if (Math.abs(delta) <= 180) {
                segments.push([[from.lat, from.lng], [to.lat, to.lng]]);
                continue;
            }

            const edge = delta > 0 ? -180 : 180;
            const wrappedLongitude = to.lng + 2 * edge;
            const progress = (edge - from.lng) / (wrappedLongitude - from.lng);
            const latitude = Number.isFinite(progress) ? from.lat + (to.lat - from.lat) * progress : from.lat;
            segments.push([[from.lat, from.lng], [latitude, edge]], [[latitude, -edge], [to.lat, to.lng]]);
        }
        return segments;
    }

    async function showHistoryOverview() {
        const map = mainInteractiveMap;
        if (!map || !['waiting', 'loading'].includes(currentState)) return;
        if (historyMarkersLayer) historyMarkersLayer.remove();
        if (trajectoryLayer) trajectoryLayer.remove();
        map.closePopup();
        map.options.zoomSnap = 0.5;
        map.fitBounds([[-60, -179], [78, 179]], {animate: false, padding: [10, 10]});
        historyMarkersLayer = L.layerGroup().addTo(map);
        const layer = historyMarkersLayer;
        const before = Date.parse(window.currentCityData?.recordedAt || '') || Date.now();

        try {
            const records = await fetchAwakeningHistory();
            if (historyMarkersLayer !== layer || !['waiting', 'loading'].includes(currentState)) return;
            const points = getOverviewPoints(records, before);
            const segments = getOverviewSegments(points);
            if (segments.length) {
                L.polyline(segments, {color: '#166534', weight: 2, opacity: 0.78}).addTo(layer);
            }
            for (const point of points) {
                L.circleMarker([point.lat, point.lng], {
                    radius: 3, color: '#166534', fillColor: '#00ff00', fillOpacity: 1, weight: 1,
                }).addTo(layer);
            }
        } catch (error) {
            console.warn('無法載入歷史軌跡', error);
        }
    }

    function getPreviousAwakening(records, current) {
        const timestamp = record => Date.parse(record.wakePressedAt || record.recordedAtDate || record.recordedAt);
        const currentTime = timestamp(current);
        return records.filter(record =>
            (!current.id || record.id !== current.id)
            && Number.isFinite(record.latitude)
            && Number.isFinite(record.longitude)
            && timestamp(record) < currentTime
        ).sort((a, b) => timestamp(b) - timestamp(a))[0];
    }

    async function showAwakeningMap(current, greeting) {
        if (!Number.isFinite(current?.latitude) || !Number.isFinite(current?.longitude)) return;
        if (!mainInteractiveMap) initMainInteractiveMap();
        const map = mainInteractiveMap;
        if (!map) return;
        map.options.zoomSnap = 0.5;

        const actual = L.latLng(current.latitude, current.longitude);
        const onSameWorld = (lat, lng) => L.latLng(lat,
            actual.lng + ((((lng - actual.lng + 180) % 360) + 360) % 360) - 180);
        const panel = document.querySelector('#resultState .result-info-panel');
        const mapRect = map.getContainer().getBoundingClientRect();
        const reserved = Number.isFinite(current.wakeTargetLatitude) && Number.isFinite(current.wakeTargetLongitude)
            ? onSameWorld(current.wakeTargetLatitude, current.wakeTargetLongitude) : null;
        const distance = document.getElementById('reservationDistance');
        const distanceKm = Number.isFinite(current.wakeDistanceKm) ? current.wakeDistanceKm
            : reserved ? map.distance(actual, reserved) / 1000 : null;
        distance.hidden = distanceKm === null;
        distance.textContent = distanceKm === null ? '' : [
            '預約距離', current.wakeTargetCityZh || current.wakeTargetCity,
            distanceKm.toLocaleString('zh-TW', {maximumFractionDigits: 1}) + ' km',
        ].filter(Boolean).join(' · ');
        fitResultStory(window.voiceStoryContent);

        if (historyMarkersLayer) historyMarkersLayer.remove();
        if (trajectoryLayer) trajectoryLayer.remove();
        historyMarkersLayer = L.layerGroup().addTo(map);
        const layer = historyMarkersLayer;

        function centerOnToday(points) {
            const size = map.getSize();
            const left = panel ? Math.max(0, panel.getBoundingClientRect().right - mapRect.left) : 0;
            const room = Math.max(0, (size.x - left) / 2 - 22);
            const minimumResultZoom = Math.max(6.5, map.getMinZoom());
            let zoom = Math.max(7, minimumResultZoom);
            while (zoom > minimumResultZoom) {
                const center = map.project(actual, zoom);
                const fits = points.every(point => {
                    const offset = map.project(point, zoom).subtract(center);
                    return Math.abs(offset.x) <= room && Math.abs(offset.y) <= size.y / 2 - 22;
                });
                if (fits) break;
                zoom -= 0.5;
            }
            const center = map.project(actual, zoom).subtract(L.point(left / 2, 0));
            map.setView(map.unproject(center, zoom), zoom, {animate: false});
        }

        if (reserved) {
            L.polyline([actual, reserved], {color: '#464646', weight: 2, dashArray: '5 5'}).addTo(layer);
            const label = document.createElement('span');
            label.textContent = '預約地點' + (distance.textContent ? ' · ' + distance.textContent : '');
            L.circleMarker(reserved, {radius: 6, color: '#222', fillColor: '#fff', fillOpacity: 1})
                .addTo(layer).bindTooltip(label);
        }

        const today = L.circleMarker(actual, {radius: 8, color: '#111', fillColor: '#00ff00', fillOpacity: 1})
            .addTo(layer);
        centerOnToday(reserved ? [reserved] : []);
        if (typeof greeting === 'string' && greeting.trim()) {
            const bubble = document.createElement('span');
            bubble.textContent = greeting.trim();
            today.bindPopup(bubble, {className: 'awakening-greeting', autoPan: false, offset: [0, -9]})
                .openPopup();
        }

        try {
            const records = await fetchAwakeningHistory();
            if (window.currentCityData !== current || historyMarkersLayer !== layer || currentState !== 'result') return;
            const previous = getPreviousAwakening(records, current);
            if (previous) {
                const point = onSameWorld(previous.latitude, previous.longitude);
                L.polyline([point, actual], {color: '#166534', weight: 3}).addTo(layer);
                const label = document.createElement('span');
                label.textContent = '上次甦醒 · ' + (previous.city_zh || previous.city);
                L.circleMarker(point, {radius: 5, color: '#166534', fillOpacity: 1})
                    .addTo(layer).bindTooltip(label);
                centerOnToday(reserved ? [point, reserved] : [point]);
                if (today.getPopup()) today.openPopup();
            }
        } catch (error) {
            console.warn('無法載入上次甦醒路線', error);
        }
    }

// 移除遺留的不完整程式碼，這些功能已經在其他地方實現

    // 新增：從 Notion 直接讀取並顯示故事文字
    async function loadAndDisplayStoryFromNotion() {
        try {
            const userName = getConfiguredUserName();
            const payload = await fetchNotionRecords({ userName, limit: 1 });
            const latestRecord = normalizeNotionRecord(payload.latest || {});
            const storyText = latestRecord.story || latestRecord.greeting || '';

            if (!storyText) {
                console.warn('⚠️ Notion 記錄中沒有故事內容');
                return false;
            }

            const storyTextEl = document.getElementById('storyText');
            if (storyTextEl) {
                storyTextEl.textContent = '剛起床，正在清喉嚨，準備為你朗誦你的甦醒日誌.....';
                setTimeout(() => startStoryTypewriter(storyText), 1000);
                return true;
            }
            return false;
        } catch (error) {
            console.error('❌ 從 Notion 讀取故事失敗:', error);
            return false;
        }
    }

    window.loadAndDisplayStoryFromNotion = loadAndDisplayStoryFromNotion;
    window.loadAndDisplayStoryFromFirebase = loadAndDisplayStoryFromNotion;

    async function forceDisplayStoryFromNotion() {
        await syncJourneyEvent();
        return currentState === 'result' && Boolean(window.voiceStoryContent);
    }

    window.forceDisplayStoryFromNotion = forceDisplayStoryFromNotion;
    window.forceDisplayStoryFromFirebase = forceDisplayStoryFromNotion;

    // 監控用戶資料載入失敗，自動嘗試強制顯示故事
    let userDataLoadAttempts = 0;
    const maxUserDataLoadAttempts = 3;
    
    function monitorUserDataLoad() {
        // 檢查是否載入成功
        if (rawUserDisplayName && rawUserDisplayName !== '') {
            console.log('✅ 用戶資料已載入:', rawUserDisplayName);
            return;
        }
        
        userDataLoadAttempts++;
        console.log(`⚠️ 用戶資料載入檢查第 ${userDataLoadAttempts} 次`);
        
        if (userDataLoadAttempts >= maxUserDataLoadAttempts) {
            console.log('🔧 用戶資料載入失敗，嘗試強制顯示故事...');
            // 強制設置用戶資料（以 .env USER_NAME 優先，無則回退 future）
            rawUserDisplayName = getConfiguredUserName();
            if (currentUserIdSpan) currentUserIdSpan.textContent = rawUserDisplayName;
            if (currentUserDisplayNameSpan) currentUserDisplayNameSpan.textContent = rawUserDisplayName;
            
            // 嘗試強制顯示故事
            setTimeout(() => {
                if (window.forceDisplayStoryFromFirebase) {
                    forceDisplayStoryFromFirebase();
                }
            }, 2000);
        } else {
            // 繼續監控
            setTimeout(monitorUserDataLoad, 5000);
        }
    }

    // 啟動用戶資料載入監控
    setTimeout(monitorUserDataLoad, 10000); // 10秒後開始監控

    async function displayLatestStoryFromNotion() {
        const userName = getConfiguredUserName();
        const payload = await fetchNotionRecords({ userName, limit: 1 });
        const latestRecord = normalizeNotionRecord(payload.latest || {});
        const storyText = latestRecord.story || latestRecord.greeting || '';
        if (!storyText) return false;
        const storyTextEl = document.getElementById('storyText');
        if (!storyTextEl) return false;
        storyTextEl.textContent = '正在為你朗誦你的甦醒日誌.....';
        setTimeout(() => startStoryTypewriter(storyText), 1000);
        return true;
    }

    window.displayLatestStoryFromNotion = displayLatestStoryFromNotion;
    window.displayLatestStoryFromFirebase = displayLatestStoryFromNotion;

    async function guaranteedStoryDisplay(cityData) {
        const storyTextEl = document.getElementById('storyText');
        if (!storyTextEl) return;
        await new Promise(resolve => setTimeout(resolve, 500));
        try {
            const success = await displayLatestStoryFromNotion();
            if (success) return;
        } catch (error) {
            console.log('⚠️ Notion 讀取失敗:', error);
        }

        const localStory = await generateLocalStory(cityData);
        if (localStory) {
            setTimeout(() => startStoryTypewriter(localStory), 500);
            return;
        }

        const city = cityData?.city || '未知之地';
        const country = cityData?.country || '神秘國度';
        startStoryTypewriter(`今天的你在${country}的${city}醒來。新的一天，新的開始！`);
    }

    // API重新生成故事
    async function generateFreshStory(cityData) {
        try {
            if (!cityData || !cityData.city || !cityData.country) {
                console.log('⚠️ 城市資料不完整，跳過API生成');
                return null;
            }

            const response = await fetch('/api/generatePiStory', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    city: cityData.city,
                    country: cityData.country
                })
            });

            if (response.ok) {
                const data = await response.json();
                console.log('✅ API重新生成故事成功:', data.story);
                return data.story;
            } else {
                console.log('⚠️ API回應失敗:', response.status);
                return null;
            }
        } catch (error) {
            console.error('❌ API重新生成故事失敗:', error);
            return null;
        }
    }

    // 最終備案故事生成 - 使用generatePiStory API
    async function generateLocalStory(cityData) {
        try {
            console.log('🔥 [最終備案] 使用generatePiStory API生成故事...');
            
            const city = cityData?.city || 'Unknown City';
            const country = cityData?.country || 'Unknown Country';
            
            const response = await fetch('/api/generatePiStory', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    city: city,
                    country: country
                })
            });

            if (response.ok) {
                const data = await response.json();
                console.log('✅ [最終備案] generatePiStory API成功:', data.story);
                return data.story;
            } else {
                console.log('⚠️ [最終備案] API回應失敗，使用超級備案');
                throw new Error(`API失敗: ${response.status}`);
            }
        } catch (error) {
            console.error('❌ [最終備案] generatePiStory API失敗:', error);
            
            // 超級最終備案：本地簡單故事
            const city = cityData?.city || '未知之地';
            const country = cityData?.country || '神秘國度';
            const fallbackStory = `今天的你在${country}的${city}醒來。這是一個充滿可能性的早晨，新的一天帶來新的希望。`;
            console.log('🔥 [超級備案] 使用本地故事:', fallbackStory);
            return fallbackStory;
        }
    }

    // 暴露強壯備援函數
    window.guaranteedStoryDisplay = guaranteedStoryDisplay;

    // 🚨 緊急故事生成 - 絕對會有結果的簡化版本
    async function emergencyStoryGeneration(cityData) {
        console.log('🚨 [緊急生成] 啟動絕對會成功的故事生成...');
        
        const storyTextEl = document.getElementById('storyText');
        if (!storyTextEl) {
            console.error('❌ [緊急生成] 找不到故事元素');
            return;
        }

        const city = cityData?.city || '未知城市';
        const country = cityData?.country || '未知國家';
        
        // 方案1：直接調用generatePiStory API
        try {
            console.log('🚨 [緊急] 嘗試generatePiStory API...');
            const response = await fetch('/api/generatePiStory', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ city, country })
            });

            if (response.ok) {
                const data = await response.json();
                if (data.story) {
                    console.log('✅ [緊急] generatePiStory成功:', data.story);
                    storyTextEl.textContent = '故事創作完成，開始朗誦...';
                    setTimeout(() => startStoryTypewriter(data.story), 800);
                    return;
                }
            }
            console.log('⚠️ [緊急] generatePiStory失敗');
        } catch (error) {
            console.log('⚠️ [緊急] generatePiStory錯誤:', error);
        }

        // 方案2：本地立即故事（絕對會執行）
        console.log('🚨 [緊急] 使用本地立即故事');
        const immediateStory = `Good Morning! 今天的你在${country}的${city}醒來。這是一個充滿希望的早晨，新的一天帶來無限可能。陽光透過窗戶灑進來，提醒你今天將是特別的一天。`;
        
        storyTextEl.textContent = '故事準備就緒...';
        setTimeout(() => {
            console.log('🎬 [緊急] 開始顯示立即故事');
            startStoryTypewriter(immediateStory);
        }, 500);
    }

    // 暴露緊急生成函數
    window.emergencyStoryGeneration = emergencyStoryGeneration;

// 🚨 最終強制確保初始狀態正確 - 延遲執行以覆蓋任何衝突
setTimeout(() => {
    console.log('🚨 執行最終強制初始狀態檢查...');
    
    const waitingStateEl = document.getElementById('waitingState');
    const loadingStateEl = document.getElementById('loadingState');
    const resultStateEl = document.getElementById('resultState');
    const errorStateEl = document.getElementById('errorState');
    
    // 檢查當前狀態
    console.log('🔍 當前狀態檢查:', {
        waitingActive: waitingStateEl?.classList.contains('active'),
        loadingActive: loadingStateEl?.classList.contains('active'),
        resultActive: resultStateEl?.classList.contains('active'),
        errorActive: errorStateEl?.classList.contains('active'),
        currentState: window.currentState
    });
    
    // 🔧 只在沒有任何狀態活躍時才強制設定等待狀態
    const hasActiveState = 
        waitingStateEl?.classList.contains('active') ||
        loadingStateEl?.classList.contains('active') ||
        resultStateEl?.classList.contains('active') ||
        errorStateEl?.classList.contains('active');
    
    if (!hasActiveState || window.currentState === 'waiting') {
        console.log('🔧 沒有活躍狀態，設定等待狀態');
        
        // 移除所有狀態
        [loadingStateEl, resultStateEl, errorStateEl].forEach(el => {
            if (el) {
                el.classList.remove('active');
            }
        });
        
        // 顯示等待狀態
        if (waitingStateEl) {
            waitingStateEl.classList.add('active');
            console.log('✅ 等待狀態已設定');
        }
        
        window.currentState = 'waiting';
    } else {
        console.log('🔧 保持當前活躍狀態:', window.currentState, '不強制設定等待狀態');
    }
    
}, 2000); // 延遲 2 秒執行，確保在所有其他初始化完成後
