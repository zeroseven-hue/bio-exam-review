/**
 * ==========================================================================
 * 七年級生物段考錯題診斷與自主訂正系統 - 核心前端邏輯 (app.js)
 * 功能特性：
 * 1. 嚴格學生端/教師端權限隔離 (學生掃 QR Code 帶 ?mode=student 徹底隱藏後台與儀表板)
 * 2. 教師後台密碼防呆保護 (預設密碼 8888，未解鎖不能進入)
 * 3. 支援任意題數與自訂配分模式 (均分制 40/42/44題 或 分段配分制 45題)
 * 4. 701~710 班級與 01~35 座號自動補零規範
 * 5. 成績輸入與錯題數精算自動防呆 (支援自訂題數與配分計算)
 * 6. 題號圓圈三態顏色切換 (灰/紅/綠)
 * 7. 10 秒閱讀防秒退溫馨提醒
 * 8. 自動跳轉下一道錯題 + 自由點選圓圈跳轉
 * 9. 錯題完成結算單：本人成績 + 全班平均 + 錯題主句清單 + 家長簽名提醒 + 平板歸位指引
 * 10. 實到應交動態扣除請假座號，精準計算全班繳交率與進度條
 * 11. 教師肉眼查核紙本機制：座號右上角「查核小徽章」+ 點擊彈窗查閱該生錯題與主句
 * 12. 大螢幕動態 QR Code 投影彈窗 (自動加上 ?mode=student)
 * 13. 非同步單向隊列寫入，絕不造成 GAS 當機
 * ==========================================================================
 */

// 全域狀態
let currentExamData = null;
let currentStudent = {
    examId: '11501_2',
    className: '701',
    seat: '01',
    name: '',
    score: 0,
    expectedWrongCount: 0,
    wrongQuestionIds: [] // 學生選取的錯題題號 (1-based)
};

let activeWrongIndex = 0; // 目前正在訂正第幾個錯題 (0 ~ wrongQuestionIds.length - 1)
let correctedStatusMap = {}; // { qId: { done: bool, chosenAns: int, userCore: string } }
let readCooldownTimer = null;
let secondsRemaining = 10;
let gasAppUrl = localStorage.getItem('gas_exam_url') || 'https://script.google.com/macros/s/AKfycby-8JV1agwhlbLTrQsMS0afAz2rnBAncu1tL4A0JZhz7rm7jqLTlUA_kfhCl8gXbgSL5w/exec';
let classSize = parseInt(localStorage.getItem('gas_class_size')) || 35;
let cachedClassAvg = 78.5; // 預設或快取之班級平均
let absentSeatsSet = new Set(); // 請假座號集合 (儲存格式 '05', '12')
let inspectedSeatsSet = new Set(); // 老師已肉眼查核紙本之座號集合
let inspectingSeatVal = null; // 當前查核彈窗正開啟之座號
let isTeacherUnlocked = false; // 教師設定密碼鎖
let dashboardRecordsMap = {}; // 雲端取回之該班真實學生作答紀錄 { '01': { seat, name, score, wrongCount, wrongQuestions, cores, status, inspected, done } }
let lastDashboardCompletedCount = 0;
let dashboardPollTimer = null; // 儀表板 15 秒自動刷新計時器
let isAvgHidden = false; // 大螢幕班平均隱私遮蔽開關
let activeDashboardExamId = '11501_2'; // 目前儀表板鎖定之考次（用於切班防呆回存）
let activeDashboardClass = '701'; // 目前儀表板鎖定之班級（用於切班防呆回存）

// 教師自訂題數與配分規格 (預設對齊 11501_2：1~20題每題2分、21~40題每題3分)
let examConfig = {
    totalQuestions: parseInt(localStorage.getItem('cfg_total_q')) || 40,
    scoreMode: localStorage.getItem('cfg_score_mode') || 'split', // 'equal' | 'split'
    scorePerQ: parseFloat(localStorage.getItem('cfg_score_per_q')) || 2.5,
    splitCut: parseInt(localStorage.getItem('cfg_split_cut')) || 20,
    splitP1: parseFloat(localStorage.getItem('cfg_split_p1')) || 2.0,
    splitP2: parseFloat(localStorage.getItem('cfg_split_p2')) || 3.0
};

// 檢查是否為學生模式 (URL 帶 ?mode=student 或純平板掃描)
const urlParams = new URLSearchParams(window.location.search);
const isStudentOnlyMode = urlParams.get('mode') === 'student';
const isDashboardOnlyMode = urlParams.get('mode') === 'dashboard';
const rawUrlClass = (urlParams.get('class') || '').trim();
const dispatchedClassName = /^(70[1-9]|710)$/.test(rawUrlClass) ? rawUrlClass : '';

// 各班實際人數對照表（對齊實際點名冊，其餘班級採用預設 classSize）
const DEFAULT_CLASS_SIZES = {
    '701': 26,
    '702': 28,
    '704': 26,
    '706': 26
};

let dispatchedCooldownSec = null; // 教師透過 QR 網址 &cool=X 派發之秒數

function getClassSizeFor(cls) {
    const key = String(cls || '').trim();
    if (DEFAULT_CLASS_SIZES[key]) return DEFAULT_CLASS_SIZES[key];
    return classSize || 35;
}

// 初始化
window.addEventListener('DOMContentLoaded', () => {
    applyPermissionMode();

    // 支援 QR 網址自帶教師指定秒數 (&cool=5)
    const rawUrlCool = urlParams.get('cool');
    if (rawUrlCool !== null && rawUrlCool !== '' && !isNaN(parseInt(rawUrlCool, 10))) {
        dispatchedCooldownSec = Math.max(0, Math.min(30, parseInt(rawUrlCool, 10)));
    }

    const dispatchedExam = urlParams.get('exam');
    const savedTeacherUnit = localStorage.getItem('cfg_dispatch_exam');
    const initialExam = (dispatchedExam && dispatchedExam !== 'custom')
        ? dispatchedExam
        : ((!isStudentOnlyMode && savedTeacherUnit) ? savedTeacherUnit : '11501_2');
    loadExamPreset(initialExam);
    const initCls = dispatchedClassName || document.getElementById('select-class')?.value || '701';
    syncClassSelectors(initCls);
    activeDashboardExamId = currentStudent.examId || '11501_2';
    activeDashboardClass = initCls;
    initSeatDropdown(initCls);
    if (dispatchedClassName) {
        prefetchStudentClassStats(currentStudent.examId, dispatchedClassName);
    }
    loadAbsentConfig();
    loadInspectedConfig();
    loadTeacherSettingsUI();
    initDashboardMatrix();

    // 跑班平板車防護：① ?reset=1 秒清並移除網址參數（防學生訂正到一半誤重整又被清空） ② 40 分鐘超時自動清空 ③ 換人防呆門禁
    if (urlParams.get('reset') === '1' || urlParams.get('fresh') === '1') {
        clearTabletStudentSession();
        finishAndReset(false);
        try {
            const cleanResetUrl = new URL(window.location.href);
            cleanResetUrl.searchParams.delete('reset');
            cleanResetUrl.searchParams.delete('fresh');
            window.history.replaceState(window.history.state, '', cleanResetUrl.toString());
        } catch (e) {}
    } else {
        checkTabletSessionGuardrail();
    }

    const dashView = document.getElementById('view-dashboard');
    if (isDashboardOnlyMode) {
        switchMainView('dashboard');
    } else if (dashView && dashView.classList.contains('active') && !isStudentOnlyMode) {
        refreshDashboardData();
    }
    startDashboardAutoPoll();
    startInspectionAutoSaveTimer();
});

function startDashboardAutoPoll() {
    if (dashboardPollTimer) clearInterval(dashboardPollTimer);
    if (isStudentOnlyMode) return;
    dashboardPollTimer = setInterval(() => {
        const dashView = document.getElementById('view-dashboard');
        if (dashView && dashView.classList.contains('active') && !document.hidden) {
            refreshDashboardData();
        }
    }, 15000);
}

function getActiveClassName() {
    const dashSel = document.getElementById('dash-class-select');
    const stuSel = document.getElementById('select-class');
    return (dashSel && dashSel.value) || (stuSel && stuSel.value) || currentStudent.className || '701';
}

function getDashboardStoragePrefix() {
    return `${currentStudent.examId}_${getActiveClassName()}`;
}

function syncClassSelectors(cls) {
    currentStudent.className = cls;
    const stuSel = document.getElementById('select-class');
    const dashSel = document.getElementById('dash-class-select');
    if (stuSel && stuSel.value !== cls) stuSel.value = cls;
    if (dashSel && dashSel.value !== cls) dashSel.value = cls;
}

// 0. 學生模式權限隔離：隱藏教師設定、全班儀表板、投影按鈕
function applyPermissionMode() {
    if (isStudentOnlyMode) {
        document.body.classList.add('student-lock-mode');
        // 確保永遠停留在學生訂正模式
        switchMainView('student');
        console.log('🛡️ 已啟動純學生訂正模式：教師後台與全班儀表板已安全隔離！');
    }
}

// 1. 初始化座號選單（依所選班級自動套用該班實際人數，例如 701→26、702→28）
function initSeatDropdown(clsOverride) {
    const seatSelect = document.getElementById('select-seat');
    if (!seatSelect) return;
    const cls = clsOverride || document.getElementById('select-class')?.value || '701';
    const maxSeats = getClassSizeFor(cls);
    const prevVal = seatSelect.value;
    seatSelect.innerHTML = '';
    for (let i = 1; i <= maxSeats; i++) {
        const val = String(i).padStart(2, '0');
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = `${val} 號`;
        seatSelect.appendChild(opt);
    }
    if (prevVal && parseInt(prevVal, 10) <= maxSeats) {
        seatSelect.value = prevVal;
    }
}

function onStudentClassChange() {
    const cls = document.getElementById('select-class')?.value || '701';
    currentStudent.className = cls;
    initSeatDropdown(cls);
}

// 2. 載入單元題庫資料
function getUnitDisplayLabel(examKey) {
    const cfgSel = document.getElementById('cfg-dispatch-exam');
    const qrSel = document.getElementById('qr-dispatch-exam');
    const refSel = cfgSel || qrSel;
    if (refSel) {
        const matched = Array.from(refSel.options).find(o => o.value === examKey);
        if (matched) return matched.textContent;
    }
    if (window.EXAM_PRESETS && window.EXAM_PRESETS[examKey] && window.EXAM_PRESETS[examKey].examTitle) {
        return window.EXAM_PRESETS[examKey].examTitle;
    }
    return examKey;
}

function loadExamPreset(examKey) {
    currentStudent.examId = examKey;
    const cfgExamSel = document.getElementById('cfg-dispatch-exam');
    const dashExamSel = document.getElementById('dash-exam-select');
    const qrExamSel = document.getElementById('qr-dispatch-exam');
    if (cfgExamSel && cfgExamSel.value !== examKey) cfgExamSel.value = examKey;
    if (dashExamSel && dashExamSel.value !== examKey) dashExamSel.value = examKey;
    if (qrExamSel && qrExamSel.value !== examKey) qrExamSel.value = examKey;

    // 同步頂部唯讀鎖定單元橫幅
    const lockedTextEl = document.getElementById('student-exam-locked-text');
    if (lockedTextEl) {
        lockedTextEl.textContent = getUnitDisplayLabel(examKey);
    }

    if (window.EXAM_PRESETS && window.EXAM_PRESETS[examKey]) {
        currentExamData = window.EXAM_PRESETS[examKey];
        if (currentExamData.totalQuestions) examConfig.totalQuestions = currentExamData.totalQuestions;
        if (currentExamData.scoreMode === 'split') {
            examConfig.scoreMode = 'split';
            examConfig.splitCut = currentExamData.splitCut || 20;
            examConfig.splitP1 = currentExamData.splitP1 || 2;
            examConfig.splitP2 = currentExamData.splitP2 || 3;
        } else if (currentExamData.defaultScorePerQ) {
            examConfig.scoreMode = 'equal';
            examConfig.scorePerQ = currentExamData.defaultScorePerQ;
        }
        renderPaletteGrid();
        onScoreInput();
    } else {
        renderPaletteGrid();
    }
}

// 取得單題配分（支援均分制與分段配分制）
function getQuestionPoints(qId) {
    if (examConfig.scoreMode === 'split') {
        return (qId <= examConfig.splitCut) ? (examConfig.splitP1 || 2) : (examConfig.splitP2 || 3);
    }
    return examConfig.scorePerQ || 2.5;
}

// 計算目前已圈選錯題之扣分總和
function getSelectedLostPoints() {
    let sum = 0;
    currentStudent.wrongQuestionIds.forEach(qId => {
        sum += getQuestionPoints(qId);
    });
    return Math.round(sum * 10) / 10;
}

function onTeacherUnitSelectChange() {
    const sel = document.getElementById('cfg-dispatch-exam');
    if (!sel) return;
    const unitKey = sel.value;
    localStorage.setItem('cfg_dispatch_exam', unitKey);
    loadExamPreset(unitKey);
    loadTeacherSettingsUI();
    loadClassStatsForTeacher();
}

function onExamChange() {
    const key = document.getElementById('select-exam').value;
    if (key === 'custom') {
        alert('請在「教師設定」面板手動調整總題數與配分模式。');
        switchMainView('settings');
        return;
    }
    loadExamPreset(key);
}

// 3. 動態渲染登入頁的「題號小圓圈盤」（分段配分時清楚標示前段／後段每題配分）
function renderPaletteGrid() {
    const grid = document.getElementById('palette-grid');
    grid.innerHTML = '';

    const count = examConfig.totalQuestions || 40;
    const isSplit = examConfig.scoreMode === 'split' && examConfig.splitCut > 0 && examConfig.splitCut < count;

    const addSectionLabel = (text) => {
        const lbl = document.createElement('div');
        lbl.className = 'palette-section-divider';
        lbl.textContent = text;
        grid.appendChild(lbl);
    };

    if (isSplit) {
        addSectionLabel(`🔹 第 1 ～ ${examConfig.splitCut} 題（每題 ${examConfig.splitP1} 分）`);
    }

    for (let i = 1; i <= count; i++) {
        if (isSplit && i === examConfig.splitCut + 1) {
            addSectionLabel(`🔸 第 ${examConfig.splitCut + 1} ～ ${count} 題（每題 ${examConfig.splitP2} 分）`);
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bubble-btn';
        if (currentStudent.wrongQuestionIds.includes(i)) {
            btn.classList.add('wrong-selected');
        }
        btn.id = `bubble-${i}`;
        btn.textContent = i;
        btn.title = `第 ${i} 題（每題 ${getQuestionPoints(i)} 分）`;
        btn.onclick = () => toggleWrongBubble(i);
        grid.appendChild(btn);
    }
}

// 4. 成績輸入監聽與應扣分／應錯題精算防呆（完美支援均分制與 1-20題2分／21-40題3分 分段制）
function onScoreInput() {
    const scoreVal = parseFloat(document.getElementById('input-score').value);
    const bubbleSection = document.getElementById('bubble-section');
    const hintText = document.getElementById('score-calc-hint');
    const targetWrongEl = document.getElementById('target-wrong-count');

    if (isNaN(scoreVal) || scoreVal < 0 || scoreVal > 100) {
        bubbleSection.classList.add('hidden');
        hintText.textContent = '請輸入 0 ~ 100 之有效分數';
        hintText.style.color = '#EF4444';
        document.getElementById('btn-start-correct').disabled = true;
        return;
    }

    bubbleSection.classList.remove('hidden');
    const lostPoints = Math.round((100 - scoreVal) * 10) / 10;
    currentStudent.score = scoreVal;
    currentStudent.expectedLostPoints = lostPoints;

    if (examConfig.scoreMode === 'equal') {
        const p = examConfig.scorePerQ || 2.5;
        const expectedWrong = Math.round(lostPoints / p);
        currentStudent.expectedWrongCount = expectedWrong;
        hintText.textContent = `全卷 ${examConfig.totalQuestions} 題均分制（${p}分/題）：扣除 ${lostPoints} 分，系統精算應有「${expectedWrong} 題」錯題。`;
        if (targetWrongEl) targetWrongEl.textContent = `${expectedWrong} 題`;
    } else {
        const cut = examConfig.splitCut;
        const p1 = examConfig.splitP1;
        const p2 = examConfig.splitP2;
        currentStudent.expectedWrongCount = (lostPoints === 0) ? 0 : -1; // 分段制以精準「應扣總分」核對
        hintText.textContent = `分段配分制（第 1～${cut} 題每題 ${p1} 分，第 ${cut + 1}～${examConfig.totalQuestions} 題每題 ${p2} 分）：您考 ${scoreVal} 分，應扣總分為「${lostPoints} 分」。`;
        if (targetWrongEl) targetWrongEl.textContent = `扣 ${lostPoints} 分`;
    }

    hintText.style.color = '#1E3A8A';
    const revTip = document.getElementById('reverse-select-tip');
    if (revTip) {
        revTip.textContent = scoreVal < 50
            ? '💡 錯題較多時，點左側「⚡ 一鍵全選錯題」再把答對的題號點掉，速度快 5 倍喔！'
            : '';
    }
    updateWrongCountUI();
}

// 4.5 錯題多時「一鍵全選／清空重選」反向快選（考不到 20 分只需點掉答對的幾題，速度快 5 倍！）
function selectAllWrongBubbles() {
    const count = examConfig.totalQuestions || 40;
    currentStudent.wrongQuestionIds = [];
    for (let i = 1; i <= count; i++) {
        currentStudent.wrongQuestionIds.push(i);
        const btn = document.getElementById(`bubble-${i}`);
        if (btn) btn.classList.add('wrong-selected');
    }
    updateWrongCountUI();
}

function clearAllWrongBubbles() {
    currentStudent.wrongQuestionIds = [];
    const count = examConfig.totalQuestions || 40;
    for (let i = 1; i <= count; i++) {
        const btn = document.getElementById(`bubble-${i}`);
        if (btn) btn.classList.remove('wrong-selected');
    }
    updateWrongCountUI();
}

// 5. 點選題號圓圈切換是否為錯題
function toggleWrongBubble(qId) {
    const btn = document.getElementById(`bubble-${qId}`);
    const idx = currentStudent.wrongQuestionIds.indexOf(qId);

    if (idx > -1) {
        currentStudent.wrongQuestionIds.splice(idx, 1);
        if (btn) btn.classList.remove('wrong-selected');
    } else {
        currentStudent.wrongQuestionIds.push(qId);
        if (btn) btn.classList.add('wrong-selected');
    }

    currentStudent.wrongQuestionIds.sort((a, b) => a - b);
    updateWrongCountUI();
}

function isWrongSelectionMatched() {
    const lostPoints = currentStudent.expectedLostPoints !== undefined
        ? currentStudent.expectedLostPoints
        : Math.round((100 - currentStudent.score) * 10) / 10;

    if (examConfig.scoreMode === 'split') {
        const selectedLost = getSelectedLostPoints();
        return Math.round(selectedLost * 10) === Math.round(lostPoints * 10);
    }
    return currentStudent.wrongQuestionIds.length === currentStudent.expectedWrongCount;
}

function updateWrongCountUI() {
    const curCount = currentStudent.wrongQuestionIds.length;
    const curEl = document.getElementById('current-wrong-count');
    const btn = document.getElementById('btn-start-correct');
    const diffEl = document.getElementById('wrong-diff-hint');

    if (examConfig.scoreMode === 'split') {
        const targetLost = currentStudent.expectedLostPoints || 0;
        const selectedLost = getSelectedLostPoints();
        const diffPts = Math.round((targetLost - selectedLost) * 10) / 10;

        if (curEl) curEl.textContent = `扣 ${selectedLost} 分（${curCount} 題）`;

        if (diffPts === 0) {
            if (curEl) curEl.className = 'badge badge-warn';
            btn.disabled = false;
            if (diffEl) {
                diffEl.className = 'wrong-diff-hint matched';
                diffEl.textContent = targetLost === 0
                    ? '🎉 您本次 100 分滿分全對！請點擊下方按鈕核對資料並完成雲端登錄！'
                    : `✅ 扣分剛好等於 ${targetLost} 分（共圈選 ${curCount} 題，100 − ${targetLost} = ${currentStudent.score} 分），可以開始訂正！`;
            }
        } else if (diffPts > 0) {
            if (curEl) curEl.className = 'badge badge-danger';
            btn.disabled = true;
            if (diffEl) {
                diffEl.className = 'wrong-diff-hint';
                diffEl.textContent = `還差 ${diffPts} 分未圈選（1～${examConfig.splitCut} 題每題 ${examConfig.splitP1} 分、${examConfig.splitCut + 1}～${examConfig.totalQuestions} 題每題 ${examConfig.splitP2} 分）`;
            }
        } else {
            if (curEl) curEl.className = 'badge badge-danger';
            btn.disabled = true;
            if (diffEl) {
                diffEl.className = 'wrong-diff-hint exceeded';
                diffEl.textContent = `多扣了 ${Math.abs(diffPts)} 分！請再點一次多選的紅色圓圈取消`;
            }
        }
        return;
    }

    const expected = currentStudent.expectedWrongCount;
    if (curEl) curEl.textContent = `${curCount} 題`;

    if (curCount === expected) {
        if (curEl) curEl.className = 'badge badge-warn';
        btn.disabled = false;
        if (diffEl) {
            diffEl.className = 'wrong-diff-hint matched';
            diffEl.textContent = expected === 0
                ? '🎉 您本次滿分全對！請點擊下方按鈕核對資料並完成雲端登錄！'
                : `✅ 錯題題數剛好吻合（共 ${expected} 題），請點擊下方按鈕核對資料！`;
        }
    } else if (curCount < expected) {
        if (curEl) curEl.className = 'badge badge-danger';
        btn.disabled = true;
        if (diffEl) {
            diffEl.className = 'wrong-diff-hint';
            diffEl.textContent = `還差 ${expected - curCount} 題未選（請對照紙本考卷繼續點選錯題題號）`;
        }
    } else {
        if (curEl) curEl.className = 'badge badge-danger';
        btn.disabled = true;
        if (diffEl) {
            diffEl.className = 'wrong-diff-hint exceeded';
            diffEl.textContent = `多選了 ${curCount - expected} 題！請再點一次多選的紅色圓圈取消`;
        }
    }
}

// 6. 點擊「核對資料並開始錯題訂正」→ 先經雲端正向盲驗（絕不公開成績）；若不符可提醒找老師確認並開放先進入訂正不卡課
const verifyFailTracker = {}; // { "701_05": { count: 0, lockUntil: 0 } }
let pendingConfirmAction = null;

function showVerifyMismatchModal(title, msg, allowBypass = false) {
    const tEl = document.getElementById('verify-mismatch-title');
    const mEl = document.getElementById('verify-mismatch-msg');
    const bypassBtn = document.getElementById('btn-bypass-verify');
    if (tEl) tEl.textContent = title;
    if (mEl) mEl.textContent = msg;
    if (bypassBtn) {
        if (allowBypass) bypassBtn.classList.remove('hidden');
        else bypassBtn.classList.add('hidden');
    }
    document.getElementById('modal-verify-mismatch')?.classList.remove('hidden');
}

function closeVerifyMismatchModal() {
    document.getElementById('modal-verify-mismatch')?.classList.add('hidden');
}

function proceedWithTeacherVerifyFlag() {
    currentStudent.scoreMismatchFlag = true;
    closeVerifyMismatchModal();
    if (typeof pendingConfirmAction === 'function') {
        pendingConfirmAction();
    }
}

function openConfirmStartModal() {
    currentStudent.scoreMismatchFlag = false;
    const name = document.getElementById('input-name').value.trim();
    if (!name || name.length < 2) {
        showVerifyMismatchModal(
            '小提醒：請先填寫真實姓名喔！',
            '請填寫您的「真實姓名」（至少 2 個字，不要填寫綽號或留白），方便老師幫您登記訂正完成紀錄 💪',
            false
        );
        document.getElementById('input-name').focus();
        return;
    }

    if (!isWrongSelectionMatched()) {
        if (examConfig.scoreMode === 'split') {
            showVerifyMismatchModal(
                '小提醒：錯題扣分還差一點點喔！',
                `您輸入的分數是 ${currentStudent.score} 分（應扣 ${currentStudent.expectedLostPoints} 分），但目前圈選的錯題共扣 ${getSelectedLostPoints()} 分。請再對照一次紙本考卷：第 1～${examConfig.splitCut} 題每題 ${examConfig.splitP1} 分、第 ${examConfig.splitCut + 1}～${examConfig.totalQuestions} 題每題 ${examConfig.splitP2} 分，看看是不是多勾或少勾一題喔！`,
                false
            );
        } else {
            showVerifyMismatchModal(
                '小提醒：錯題題數還差一點點喔！',
                `您輸入的分數是 ${currentStudent.score} 分（應有 ${currentStudent.expectedWrongCount} 題錯題），目前圈選了 ${currentStudent.wrongQuestionIds.length} 題，請再核對一次紙本考卷喔！`,
                false
            );
        }
        return;
    }

    const cls = document.getElementById('select-class').value;
    const seat = document.getElementById('select-seat').value;
    const failKey = `${cls}_${seat}`;
    const tracker = verifyFailTracker[failKey] || { count: 0, lockUntil: 0 };

    const showConfirmDialog = () => {
        document.getElementById('confirm-unit-text').textContent = getUnitDisplayLabel(currentStudent.examId);
        document.getElementById('confirm-identity-text').textContent = `${cls} 班 ${seat} 號 ${name}`;
        document.getElementById('confirm-score-text').textContent = `${currentStudent.score} 分`;
        document.getElementById('confirm-wrongs-text').textContent = currentStudent.wrongQuestionIds.length === 0
            ? '🎉 0 題（100 分滿分全對！）'
            : `第 ${currentStudent.wrongQuestionIds.join(', ')} 題（共 ${currentStudent.wrongQuestionIds.length} 題，合計扣 ${getSelectedLostPoints()} 分）`;
        document.getElementById('modal-confirm-start').classList.remove('hidden');
    };
    pendingConfirmAction = showConfirmDialog;

    // 防猜分冷卻檢查（連錯 3 次不卡死：可先進入訂正並請老師核對成績）
    if (Date.now() < tracker.lockUntil) {
        showVerifyMismatchModal(
            '💛 請找老師確認一下成績喔！',
            '系統剛剛連續核對有 3 次小出入，請記得找老師確認您的紙本成績與姓名！為了不耽誤您訂正的時間，您可以直接點下方按鈕「先進入訂正」，系統會幫您標記提醒老師核對喔～',
            true
        );
        return;
    }

    // 若無 GAS 網址，直接開啟二次核對彈窗
    if (!gasAppUrl) {
        showConfirmDialog();
        return;
    }

    const startBtn = document.getElementById('btn-start-correct');
    const origBtnText = startBtn ? startBtn.textContent : '';
    if (startBtn) {
        startBtn.disabled = true;
        startBtn.textContent = '🔍 正在核對資料，請稍候...';
    }

    let settled = false;
    const restoreBtn = () => {
        if (startBtn) {
            startBtn.disabled = false;
            startBtn.textContent = origBtnText || '核對資料並開始錯題訂正 🚀';
        }
    };

    // 5 秒網路逾時容錯：若教室 Wi-Fi 慢不卡死學生
    const timeoutGuard = setTimeout(() => {
        if (settled) return;
        settled = true;
        restoreBtn();
        showConfirmDialog();
    }, 5000);

    const vUrl = `${gasAppUrl}?action=verifyScore&examId=${encodeURIComponent(currentStudent.examId)}&class=${encodeURIComponent(cls)}&seat=${encodeURIComponent(seat)}&name=${encodeURIComponent(name)}&score=${encodeURIComponent(currentStudent.score)}`;
    fetch(vUrl)
        .then(res => res.json())
        .then(data => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutGuard);
            restoreBtn();

            if (!data || data.ok !== false) {
                verifyFailTracker[failKey] = { count: 0, lockUntil: 0 };
                currentStudent.scoreMismatchFlag = false;
                pendingCloudResumeData = (data && data.resumeProgress) ? data.resumeProgress : null;
                showConfirmDialog();
                return;
            }

            if (data.reason === 'absent') {
                showVerifyMismatchModal(
                    '💛 請找老師確認補考成績喔！',
                    '系統目前尚未登記這個座號的補考分數。您可以先舉手找老師確認，也可以先點下方按鈕「直接開始訂正」不浪費時間，完成後拿考卷給老師一併確認即可！',
                    true
                );
                return;
            }

            // 正向、不指責的溫馨誤登提醒（絕不洩漏真實分數；同時開放先進入訂正不卡課！）
            tracker.count = (tracker.count || 0) + 1;
            if (tracker.count >= 3) {
                tracker.lockUntil = Date.now() + 60000;
                tracker.count = 0;
                verifyFailTracker[failKey] = tracker;
                showVerifyMismatchModal(
                    '💛 請找老師確認成績喔！（可先進入訂正）',
                    '系統連續核對 3 次與登記紀錄略有不同（可能是罕見字選字或讀卡分數誤差）。為了不耽誤您上課時間，您可以先點下方按鈕直接進去訂正錯題，同時記得找老師確認一下紙本成績喔！',
                    true
                );
            } else {
                verifyFailTracker[failKey] = tracker;
                showVerifyMismatchModal(
                    '🌟 小提醒：成績或姓名好像有誤登，請找老師確認喔！',
                    '系統核對到您輸入的「班級、座號、真實姓名或紙本成績」與紀錄有一點小出入（可能是選錯同音字或手滑誤登）。建議先再核對一次紙本考卷；如果確認沒打錯，也可以直接點下方「先進入訂正」，系統會標記提醒老師查核時幫您確認成績 💪',
                    true
                );
            }
        })
        .catch(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutGuard);
            restoreBtn();
            showConfirmDialog();
        });
}

function closeConfirmStartModal() {
    document.getElementById('modal-confirm-start').classList.add('hidden');
}

function proceedToCorrection() {
    closeConfirmStartModal();

    currentStudent.name = document.getElementById('input-name').value.trim();
    currentStudent.className = document.getElementById('select-class').value;
    currentStudent.seat = document.getElementById('select-seat').value;

    // 記錄本台平板目前學生暫存（搭配 40 分鐘超時與點亮換人防呆門禁，退出時會徹底清除）
    saveTabletStudentSession();

    // 預先從雲端快取本班教師公告之組距與班平均（結算單秒速顯示）
    prefetchStudentClassStats(currentStudent.examId, currentStudent.className);

    // 滿分生（錯 0 題）同樣寫入雲端試算表，讓儀表板亮綠燈並留存紀錄！
    if (currentStudent.expectedWrongCount === 0) {
        correctedStatusMap = {};
        triggerQueueSubmission();
        return;
    }

    // 立即於背景回報「訂正中」讓大螢幕儀表板亮起 🔴 紅燈
    const resumeDoneSet = new Set(
        (pendingCloudResumeData && Array.isArray(pendingCloudResumeData.doneQuestions))
            ? pendingCloudResumeData.doneQuestions.map(n => parseInt(n, 10))
            : []
    );
    currentStudent.isReturned = !!(pendingCloudResumeData && pendingCloudResumeData.returned);
    currentStudent.returnNote = (pendingCloudResumeData && pendingCloudResumeData.returnNote) || '';
    pendingCloudResumeData = null;

    correctedStatusMap = {};
    currentStudent.wrongQuestionIds.forEach(id => {
        const alreadyDone = resumeDoneSet.has(id);
        correctedStatusMap[id] = {
            done: alreadyDone,
            chosenAns: -1,
            paperChecked: alreadyDone,
            cooledDown: alreadyDone,
            userCore: alreadyDone ? '已完成紙本抄寫訂正' : ''
        };
    });

    reportStartCorrectionToGAS();

    document.getElementById('card-login').classList.add('hidden');
    document.getElementById('card-correct').classList.remove('hidden');

    document.getElementById('tag-student').textContent = `${currentStudent.className}班 ${currentStudent.seat}號 ${currentStudent.name}`;
    document.getElementById('tag-score').textContent = currentStudent.score;

    const firstUnfinished = currentStudent.wrongQuestionIds.findIndex(id => !correctedStatusMap[id].done);
    activeWrongIndex = firstUnfinished !== -1 ? firstUnfinished : 0;
    renderReturnNoteBanner();
    renderCorrectCircleNav();
    updateStudentProgressStrip();
    loadActiveQuestion();
    saveCorrectionDraft();

    if (resumeDoneSet.size > 0 && !currentStudent.isReturned) {
        const doneInList = currentStudent.wrongQuestionIds.filter(id => correctedStatusMap[id].done).length;
        if (doneInList > 0 && doneInList < currentStudent.wrongQuestionIds.length) {
            alert(`👋 歡迎回來！系統已為您自動接續上次進度（已完成 ${doneInList} / ${currentStudent.wrongQuestionIds.length} 題），將直接從下一道未完成題目繼續喔 💪`);
        }
    }
}

let pendingCloudResumeData = null;
let bgProgressSyncTimer = null;

function getCompletedQuestionIds() {
    return currentStudent.wrongQuestionIds.filter(id => correctedStatusMap[id] && correctedStatusMap[id].done);
}

function updateStudentProgressStrip() {
    const total = currentStudent.wrongQuestionIds.length;
    const doneIds = getCompletedQuestionIds();
    const doneCount = doneIds.length;
    const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

    const fillEl = document.getElementById('student-progress-bar-fill');
    if (fillEl) fillEl.style.width = `${pct}%`;

    const encEl = document.getElementById('student-progress-encourage');
    if (encEl) {
        if (currentStudent.isReturned) {
            encEl.textContent = `↩️ 老師退回補訂正中（已完成 ${doneCount} / ${total} 題）｜補完紙本後請按下方紫色按鈕重新送交！`;
        } else if (doneCount === 0) {
            encEl.textContent = `💪 共 ${total} 題待訂正｜每完成 1 題自動雲端存檔，下課還沒寫完可點「💾 暫存進度並退出」下次繼續！`;
        } else if (pct < 50) {
            encEl.textContent = `🌟 太棒了！已完成 ${doneCount} / ${total} 題（${pct}%）｜隨時可點「💾 暫存並退出」，下次直接從下一題繼續不用重寫！`;
        } else if (doneCount < total) {
            encEl.textContent = `🔥 已經完成超過一半啦（${doneCount} / ${total} 題，${pct}%）！加油，還差最後 ${total - doneCount} 題！`;
        } else {
            encEl.textContent = `🎉 太強了！全部 ${total} 題皆已完成訂正！`;
        }
    }
}

function renderReturnNoteBanner() {
    const banner = document.getElementById('return-note-banner');
    const noteEl = document.getElementById('return-note-text');
    if (!banner) return;
    if (currentStudent.isReturned) {
        banner.classList.remove('hidden');
        if (noteEl) {
            noteEl.textContent = currentStudent.returnNote || '老師提醒：請確認紙本考卷錯題主句已完整抄寫後，點擊下方按鈕重新送交！';
        }
    } else {
        banner.classList.add('hidden');
    }
}

// 跨節／跨平板一鍵雲端續作（僅需輸入班級＋座號＋姓名＋分數，免重勾 30+ 顆錯題圓圈！）
function tryCloudResumeLogin() {
    const cls = document.getElementById('select-class')?.value || '701';
    const seat = document.getElementById('select-seat')?.value || '01';
    const name = (document.getElementById('input-name')?.value || '').trim();
    const scoreVal = parseFloat(document.getElementById('input-score')?.value);

    if (!name) {
        alert('請先在步驟 1 輸入您的「真實姓名」再按一鍵續作喔！');
        document.getElementById('input-name')?.focus();
        return;
    }
    if (isNaN(scoreVal) || scoreVal < 0 || scoreVal > 100) {
        alert('為保護個人成績隱私，請先在步驟 2 輸入您的「紙本考卷原始成績」核對身分，才能載入您的專屬續作進度喔！');
        document.getElementById('input-score')?.focus();
        return;
    }
    if (!gasAppUrl) {
        alert('目前為離線模式，無法讀取雲端續作進度。');
        return;
    }

    const btn = document.getElementById('btn-cloud-resume');
    const hint = document.getElementById('cloud-resume-hint');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '🔍 正在尋找您的進度...';
    }
    if (hint) hint.textContent = '⏳ 正在向雲端核對您的專屬進度（僅查詢本人紀錄）...';

    const restoreUI = () => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '☁️ 一鍵續作上次進度';
        }
    };

    const url = `${gasAppUrl}?action=getMyProgress&examId=${encodeURIComponent(currentStudent.examId)}&class=${encodeURIComponent(cls)}&seat=${encodeURIComponent(seat)}&name=${encodeURIComponent(name)}&score=${encodeURIComponent(scoreVal)}`;
    fetch(url)
        .then(res => res.json())
        .then(data => {
            restoreUI();
            if (data && data.status === 'success' && data.found && data.resumeProgress) {
                const rp = data.resumeProgress;
                const wList = Array.isArray(rp.wrongQuestions) ? rp.wrongQuestions : [];
                if (wList.length === 0) {
                    if (hint) hint.textContent = '查無未完成錯題，請直接依紙本勾選開始。';
                    alert('系統查到您的紀錄尚無錯題清單，請直接依紙本考卷勾選錯題開始喔！');
                    return;
                }
                currentStudent.className = cls;
                currentStudent.seat = seat;
                currentStudent.name = name;
                currentStudent.score = scoreVal;
                currentStudent.expectedLostPoints = Math.round((100 - scoreVal) * 10) / 10;
                currentStudent.expectedWrongCount = wList.length;
                currentStudent.wrongQuestionIds = wList.slice().sort((a, b) => a - b);
                currentStudent.isReturned = !!rp.returned;
                currentStudent.returnNote = rp.returnNote || '';
                currentStudent.scoreMismatchFlag = false;

                const doneSet = new Set((rp.doneQuestions || []).map(n => parseInt(n, 10)));
                correctedStatusMap = {};
                currentStudent.wrongQuestionIds.forEach(id => {
                    const isD = doneSet.has(id);
                    correctedStatusMap[id] = {
                        done: isD,
                        chosenAns: -1,
                        paperChecked: isD,
                        cooledDown: isD,
                        userCore: isD ? '已完成紙本抄寫訂正' : ''
                    };
                });

                saveTabletStudentSession();
                prefetchStudentClassStats(currentStudent.examId, currentStudent.className);

                document.getElementById('card-login')?.classList.add('hidden');
                document.getElementById('card-correct')?.classList.remove('hidden');
                document.getElementById('tag-student').textContent = `${currentStudent.className}班 ${currentStudent.seat}號 ${currentStudent.name}`;
                document.getElementById('tag-score').textContent = currentStudent.score;

                const firstUnfinished = currentStudent.wrongQuestionIds.findIndex(id => !correctedStatusMap[id].done);
                activeWrongIndex = firstUnfinished !== -1 ? firstUnfinished : 0;
                renderReturnNoteBanner();
                renderCorrectCircleNav();
                updateStudentProgressStrip();
                loadActiveQuestion();
                saveCorrectionDraft();

                const doneCnt = getCompletedQuestionIds().length;
                if (rp.returned) {
                    alert(`↩️ 已載入老師退回的補訂正紀錄！\n\n老師提醒：${rp.returnNote || '請依紙本指示補完訂正後重新送交'}\n\n補寫完成後，請點上方紫色「重新送交」按鈕喔！`);
                } else {
                    alert(`👋 歡迎回來 ${name}！\n\n已自動為您還原上次的 ${wList.length} 題錯題，其中「${doneCnt} 題」已經完成免重寫，現在直接從下一道未完成題目繼續加油 💪`);
                }
            } else if (data && data.alreadyCompleted) {
                if (hint) hint.textContent = '🎉 系統顯示您本次段考已全部完成並交卷囉！';
                alert('🎉 系統顯示您本次段考已經「全部完成並交卷」囉！\n\n如果老師有要求補訂正，請先請老師在儀表板幫您點擊「↩️ 退回補訂正」，再回來點一鍵續作即可！');
            } else {
                if (hint) hint.textContent = '尚未查到未完成紀錄（請核對姓名、座號與分數，或直接於下方開始首次訂正）';
                alert(`目前雲端查無「${cls} 班 ${seat} 號 ${name}（${scoreVal} 分）」的未完成／退回進度。\n\n• 如果您是第一次開始訂正，請直接在下方點選錯題開始！\n• 如果上次有寫一半，請確認班級、座號、姓名與分數是否與上次完全一致。`);
            }
        })
        .catch(() => {
            restoreUI();
            if (hint) hint.textContent = '⚠️ 網路暫時忙碌，請稍後再試一次';
            alert('⚠️ 雲端連線暫時忙碌，請稍後再點一次「☁️ 一鍵續作上次進度」。');
        });
}

// 學生逐題完成後「背景靜音存檔」（0ms 不拖慢跳題，含 1.6 秒防連點合併＋隨機錯開防塞車）
function scheduleBackgroundProgressSync() {
    if (!gasAppUrl || !currentStudent.name || !currentStudent.wrongQuestionIds.length) return;
    const pill = document.getElementById('cloud-autosave-pill');
    if (pill) {
        pill.textContent = '⏳ 進度背景備份中...';
        pill.style.background = '#FEF3C7';
        pill.style.color = '#92400E';
    }
    if (bgProgressSyncTimer) clearTimeout(bgProgressSyncTimer);
    const delayMs = 1600 + Math.floor(Math.random() * 1200);
    bgProgressSyncTimer = setTimeout(() => {
        bgProgressSyncTimer = null;
        flushProgressToGAS(false);
    }, delayMs);
}

function flushProgressToGAS(waitForConfirm = false) {
    if (!gasAppUrl || !currentStudent.name) return Promise.resolve(true);
    const doneIds = getCompletedQuestionIds();
    const payload = {
        action: 'saveProgress',
        examId: currentStudent.examId,
        className: currentStudent.className,
        seat: currentStudent.seat,
        name: currentStudent.name,
        score: currentStudent.score,
        wrongCount: currentStudent.wrongQuestionIds.length,
        wrongQuestions: currentStudent.wrongQuestionIds,
        doneQuestions: doneIds
    };
    const pill = document.getElementById('cloud-autosave-pill');
    const req = fetch(gasAppUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    }).then(() => {
        if (pill) {
            const hhmm = typeof getCurrentHHMM === 'function' ? getCurrentHHMM() : '';
            pill.textContent = `☁️ 雲端已備份 (${doneIds.length}/${currentStudent.wrongQuestionIds.length}) ${hhmm}`;
            pill.style.background = '#ECFDF5';
            pill.style.color = '#047857';
        }
        return true;
    }).catch(() => {
        if (pill) {
            pill.textContent = '⚠️ 暫存本機中（待網路恢復同步）';
            pill.style.background = '#FEE2E2';
            pill.style.color = '#991B1B';
        }
        return false;
    });

    if (!waitForConfirm) return req;
    return Promise.race([req, new Promise(resolve => setTimeout(() => resolve(true), 5000))]);
}

// 下課打鐘還沒寫完時專用：「💾 暫存進度並退出」— 立即存上雲端＋安心提示＋徹底清空共用平板個資！
function saveProgressAndExit() {
    const total = currentStudent.wrongQuestionIds.length;
    const doneCount = getCompletedQuestionIds().length;
    const msg = `要將目前的進度（已完成 ${doneCount} / ${total} 題）存到雲端並安全退出嗎？\n\n• 存檔後平板會自動清空您的個人資料，留給下一班同學乾淨畫面。\n• 下次換任何一台平板，只要輸入班級、座號、姓名、分數並點「☁️ 一鍵續作上次進度」，就能直接從下一題繼續寫，完全不會白寫喔！`;
    if (!confirm(msg)) return;

    if (bgProgressSyncTimer) {
        clearTimeout(bgProgressSyncTimer);
        bgProgressSyncTimer = null;
    }

    const btn = document.getElementById('btn-pause-save-exit');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 正在存檔...';
    }

    flushProgressToGAS(true).then(() => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '💾 暫存進度並退出';
        }
        const stuName = currentStudent.name;
        const stuSeat = currentStudent.seat;
        finishAndReset(false);
        alert(`✅ 已幫 ${stuName}（${stuSeat} 號）安全存檔雲端進度（已完成 ${doneCount} / ${total} 題）！\n\n• 本平板的姓名、座號與分數已徹底清除乾淨。\n• 下次重登輸入姓名與分數後點「☁️ 一鍵續作上次進度」，就能直接接續剩下的 ${Math.max(0, total - doneCount)} 題喔！\n• 現在請安心歸位平板～`);
    });
}

// 老師退回補訂正專用：學生確認已依老師指示補完紙本後重新送交
function resubmitReturnedCorrection() {
    const unfinishedCount = currentStudent.wrongQuestionIds.filter(id => !(correctedStatusMap[id] && correctedStatusMap[id].done)).length;
    if (unfinishedCount > 0) {
        const proceed = confirm(`您目前還有 ${unfinishedCount} 題尚未逐題完成確認。\n\n• 按「取消」繼續把剩下題目完成（推薦）\n• 按「確定」表示您已全部依老師紙本指示補完，立刻重新送交`);
        if (!proceed) return;
    } else {
        if (!confirm('確定已經依照老師的退回提醒，將紙本考卷確實補訂正完成並重新送交嗎？')) return;
    }
    currentStudent.wrongQuestionIds.forEach(id => {
        if (!correctedStatusMap[id]) correctedStatusMap[id] = {};
        correctedStatusMap[id].done = true;
        correctedStatusMap[id].paperChecked = true;
        if (!correctedStatusMap[id].userCore) correctedStatusMap[id].userCore = '已依老師提醒完成紙本補訂正';
    });
    currentStudent.isReturned = false;
    currentStudent.returnNote = '';
    triggerQueueSubmission();
}

function reportStartCorrectionToGAS() {
    if (!gasAppUrl) return;
    const payload = {
        action: 'startCorrection',
        examId: currentStudent.examId,
        className: currentStudent.className,
        seat: currentStudent.seat,
        name: currentStudent.name,
        score: currentStudent.score,
        wrongCount: currentStudent.wrongQuestionIds.length,
        wrongQuestions: currentStudent.wrongQuestionIds,
        doneQuestions: getCompletedQuestionIds()
    };
    const sendOnce = (attempt) => {
        fetch(gasAppUrl, {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }).catch(err => {
            console.log(`訂正中狀態回報(第${attempt}次):`, err);
            if (attempt < 2) {
                setTimeout(() => sendOnce(attempt + 1), 3000);
            }
        });
    };
    // 智慧隨機分流（0.3～4.5 秒錯開），避免全班 30 台平板同毫秒撞車塞滿試算表排隊鎖
    const staggerMs = Math.floor(Math.random() * 4200) + 300;
    setTimeout(() => sendOnce(1), staggerMs);
}

function resetForNextStudent() {
    if (confirm('確定要清空目前畫面並換下一位同學重新登入嗎？')) {
        clearInterval(readCooldownTimer);
        finishAndReset();
    }
}

// 7. 渲染訂正頁面的上方圓圈盤
function renderCorrectCircleNav() {
    const container = document.getElementById('correct-circle-nav');
    container.innerHTML = '';

    currentStudent.wrongQuestionIds.forEach((qId, idx) => {
        const circle = document.createElement('button');
        circle.type = 'button';
        circle.className = 'nav-circle state-wrong';
        circle.id = `nav-c-${qId}`;
        circle.textContent = qId;

        if (correctedStatusMap[qId] && correctedStatusMap[qId].done) {
            circle.className = 'nav-circle state-done';
            circle.innerHTML = `${qId} ✓`;
        }

        if (idx === activeWrongIndex) {
            circle.classList.add('active-current');
        }

        circle.onclick = () => {
            jumpToWrongIndex(idx);
        };
        container.appendChild(circle);
    });
}

// 8. 載入當前要訂正的錯題（支援還原已作答狀態、已讀題目不重複倒數）
function loadActiveQuestion() {
    if (activeWrongIndex < 0 || activeWrongIndex >= currentStudent.wrongQuestionIds.length) return;

    const qId = currentStudent.wrongQuestionIds[activeWrongIndex];
    const state = correctedStatusMap[qId] || { done: false, chosenAns: -1, paperChecked: false, cooledDown: false, userCore: '' };
    correctedStatusMap[qId] = state;

    let qData = currentExamData && currentExamData.questions ? currentExamData.questions.find(q => q.id === qId) : null;

    if (!qData) {
        qData = {
            id: qId,
            question: `【第 ${qId} 題 觀念檢視】請對照您的紙本考卷第 ${qId} 題題目與選項進行訂正。`,
            options: ['A. 選項 A 核心觀念', 'B. 選項 B 核心觀念', 'C. 選項 C 核心觀念', 'D. 選項 D 核心觀念'],
            answer: 0,
            analysis: ['請依紙本考卷老師給予之詳解，認真檢視本題錯誤關鍵原因。'],
            coreSentence: `第 ${qId} 題核心觀念訂正（請確實抄寫至紙本考卷上）。`
        };
    }

    document.getElementById('correct-progress-text').textContent = `${activeWrongIndex + 1} / ${currentStudent.wrongQuestionIds.length}`;
    document.getElementById('q-number-badge').textContent = `第 ${qData.id} 題`;
    document.getElementById('q-text').textContent = qData.question;

    const passageBox = document.getElementById('passage-box');
    if (qData.passage) {
        passageBox.classList.remove('hidden');
        document.getElementById('passage-content').innerHTML = qData.passage;
    } else {
        passageBox.classList.add('hidden');
    }

    const optList = document.getElementById('options-list');
    optList.innerHTML = '';

    qData.options.forEach((optText, optIdx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'opt-btn';
        if (state.chosenAns === optIdx && optIdx === qData.answer) {
            btn.classList.add('selected-correct');
        }
        btn.id = `opt-btn-${optIdx}`;
        btn.textContent = optText;
        btn.onclick = () => onSelectOption(optIdx, qData);
        optList.appendChild(btn);
    });

    const analysisList = document.getElementById('analysis-list');
    analysisList.innerHTML = '';
    if (Array.isArray(qData.analysis)) {
        qData.analysis.forEach(item => {
            const p = document.createElement('div');
            p.className = 'analysis-item';
            p.textContent = item;
            analysisList.appendChild(p);
        });
    }

    document.getElementById('core-sentence-text').textContent = qData.coreSentence || '請認真理解題目考查之生理核心機制。';

    // 還原單題紙本抄寫勾選狀態
    const paperCheck = document.getElementById('check-single-paper');
    const paperCard = document.getElementById('paper-check-card');
    if (paperCheck) {
        paperCheck.checked = !!(state.paperChecked || state.done);
        if (paperCard) paperCard.classList.toggle('checked', paperCheck.checked);
    }

    startReadCooldown(qId);
    renderCorrectCircleNav();
}

function onSinglePaperCheckChange() {
    const qId = currentStudent.wrongQuestionIds[activeWrongIndex];
    const paperCheck = document.getElementById('check-single-paper');
    const paperCard = document.getElementById('paper-check-card');
    const checked = !!(paperCheck && paperCheck.checked);
    if (correctedStatusMap[qId]) {
        correctedStatusMap[qId].paperChecked = checked;
    }
    if (paperCard) paperCard.classList.toggle('checked', checked);
}

// 9. 10 秒閱讀防秒退計時器（已讀滿 10 秒或已完成的題目切回來不再重複倒數！）
function startReadCooldown(qId) {
    clearInterval(readCooldownTimer);
    const banner = document.getElementById('cooldown-banner');
    const secEl = document.getElementById('cooldown-sec');
    const confirmBtn = document.getElementById('btn-confirm-single-correct');
    const state = correctedStatusMap[qId];

    const rawLocalCool = parseInt(localStorage.getItem('gas_cooldown_sec'));
    const waitSec = (dispatchedCooldownSec !== null)
        ? dispatchedCooldownSec
        : (isNaN(rawLocalCool) ? 10 : rawLocalCool);

    if ((state && (state.cooledDown || state.done)) || waitSec <= 0) {
        secondsRemaining = 0;
        banner.classList.add('hidden');
        confirmBtn.disabled = false;
        if (state) state.cooledDown = true;
        return;
    }

    secondsRemaining = waitSec;
    secEl.textContent = secondsRemaining;
    banner.classList.remove('hidden');
    confirmBtn.disabled = true;

    readCooldownTimer = setInterval(() => {
        secondsRemaining--;
        if (secondsRemaining <= 0) {
            clearInterval(readCooldownTimer);
            secondsRemaining = 0;
            if (correctedStatusMap[qId]) correctedStatusMap[qId].cooledDown = true;
            banner.classList.add('hidden');
            confirmBtn.disabled = false;
        } else {
            secEl.textContent = secondsRemaining;
        }
    }, 1000);
}

// 10. 點選選項作答
function onSelectOption(optIdx, qData) {
    if (secondsRemaining > 0) {
        alert(`⏳ 請勿急著作答！\n\n本題為您的段考錯題，請先認真研讀選項解析並抄寫紙本筆記 ${secondsRemaining} 秒，理解後再點選正確答案喔！`);
        return;
    }

    const qId = qData.id;
    const optButtons = document.querySelectorAll('.opt-btn');
    optButtons.forEach(b => b.classList.remove('selected-correct', 'selected-wrong'));

    const isCorrect = (optIdx === qData.answer);
    const clickedBtn = document.getElementById(`opt-btn-${optIdx}`);

    if (isCorrect) {
        clickedBtn.classList.add('selected-correct');
        correctedStatusMap[qId].chosenAns = optIdx;
    } else {
        clickedBtn.classList.add('selected-wrong');
        alert('❌ 答案不正確喔！請再次對照下方的【選項除錯解析】重新思考。');
    }
}

// 11. 確認完成此題訂正並「自動跳至下一題錯題」（紙本優先三道防呆：10秒冷卻＋選正解＋勾選已抄寫紙本）
function confirmCurrentQuestion() {
    const qId = currentStudent.wrongQuestionIds[activeWrongIndex];
    let qData = currentExamData && currentExamData.questions ? currentExamData.questions.find(q => q.id === qId) : null;
    const expectedAns = qData ? qData.answer : 0;
    const paperChecked = !!(document.getElementById('check-single-paper')?.checked);

    if (correctedStatusMap[qId].chosenAns !== expectedAns) {
        alert('⚠️ 請先在上方點選本題的「正確選項」答案！');
        return;
    }

    if (!paperChecked) {
        alert('✍️ 請確認已將上方「核心主句」抄寫至紙本考卷上，並勾選「我已完成紙本訂正」方塊！');
        document.getElementById('check-single-paper')?.focus();
        return;
    }

    correctedStatusMap[qId].done = true;
    correctedStatusMap[qId].paperChecked = true;
    correctedStatusMap[qId].userCore = '已完成紙本抄寫訂正';
    saveCorrectionDraft();
    updateStudentProgressStrip();

    const allDone = currentStudent.wrongQuestionIds.every(id => correctedStatusMap[id].done);

    if (allDone) {
        if (bgProgressSyncTimer) {
            clearTimeout(bgProgressSyncTimer);
            bgProgressSyncTimer = null;
        }
        currentStudent.isReturned = false;
        currentStudent.returnNote = '';
        triggerQueueSubmission();
    } else {
        // 0ms 無感跳題：先立刻切換到下一題，背景靜音更新單生進度，完全不拖慢畫面！
        findAndJumpNextUnfinished();
        scheduleBackgroundProgressSync();
    }
}

function findAndJumpNextUnfinished() {
    let nextIdx = -1;
    for (let i = 0; i < currentStudent.wrongQuestionIds.length; i++) {
        const id = currentStudent.wrongQuestionIds[i];
        if (!correctedStatusMap[id].done) {
            nextIdx = i;
            break;
        }
    }

    if (nextIdx !== -1) {
        activeWrongIndex = nextIdx;
        saveCorrectionDraft();
        loadActiveQuestion();
    }
}

function jumpToWrongIndex(idx) {
    if (secondsRemaining > 0 && idx !== activeWrongIndex) {
        const proceed = confirm(`⏳ 閱讀計時尚未結束（剩餘 ${secondsRemaining} 秒），建議先讀完本題。是否確定要切換到其他錯題？`);
        if (!proceed) return;
    }
    activeWrongIndex = idx;
    loadActiveQuestion();
}

// 12. 排隊交卷（防同時繳交衝突＋教室 Wi-Fi 8 秒逾時放行保護）
function triggerQueueSubmission() {
    const queueModal = document.getElementById('modal-queue');
    queueModal.classList.remove('hidden');

    const jitter = Math.floor(Math.random() * 800) + 200;
    setTimeout(() => {
        submitRecordToGAS();
    }, jitter);
}

function submitRecordToGAS() {
    const coreEntries = currentStudent.wrongQuestionIds.map(id => ({
        id: id,
        core: (correctedStatusMap[id] && correctedStatusMap[id].userCore) || '已完成紙本抄寫訂正'
    }));
    if (currentStudent.scoreMismatchFlag) {
        coreEntries.unshift({
            id: '核對提醒',
            core: '⚠️ 登入時姓名或成績與隱藏核對庫略有出入，請老師查核紙本時順便確認！'
        });
    }

    const payload = {
        action: 'submitRecord',
        examId: currentStudent.examId,
        className: currentStudent.className,
        seat: currentStudent.seat,
        name: currentStudent.name,
        score: currentStudent.score,
        wrongCount: currentStudent.wrongQuestionIds.length,
        wrongQuestions: currentStudent.wrongQuestionIds,
        correctedCores: coreEntries
    };

    let settled = false;
    const finishOnce = (syncedOk) => {
        if (settled) return;
        settled = true;
        onSubmissionSuccess(syncedOk);
    };

    if (gasAppUrl) {
        // 8 秒 Wi-Fi 塞車保護：絕不讓學生卡死在同步轉圈畫面
        const fallbackTimer = setTimeout(() => finishOnce(false), 8000);
        fetch(gasAppUrl, {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }).then(() => {
            clearTimeout(fallbackTimer);
            finishOnce(true);
        }).catch(err => {
            clearTimeout(fallbackTimer);
            console.error('GAS 同步異常:', err);
            finishOnce(false);
        });
    } else {
        setTimeout(() => finishOnce(true), 600);
    }
}

function onSubmissionSuccess(syncedOk = true) {
    document.getElementById('modal-queue').classList.add('hidden');
    showSummaryModal(syncedOk);
}

// 13. 顯示結算彈窗 (本人成績 + 完成題數 + 雲端狀態 + 主句總清單 + 家長簽名提醒 + 平板歸位指引)
function showSummaryModal(syncedOk = true) {
    const modal = document.getElementById('modal-summary');
    modal.classList.remove('hidden');

    document.getElementById('modal-my-score').textContent = `${currentStudent.score} 分`;
    document.getElementById('modal-corrected-count').textContent = `${currentStudent.wrongQuestionIds.length} 題`;
    const statusEl = document.getElementById('modal-cloud-status');
    if (statusEl) {
        statusEl.textContent = syncedOk ? '✅ 已登錄' : '⏳ 背景同步中';
    }
    document.getElementById('modal-return-seat').textContent = `${currentStudent.seat} 號`;

    // 載入並渲染教師公告之本班組距與班級平均（供學生抄寫於紙本考卷）
    renderStudentSummaryClassStats(currentStudent.examId, currentStudent.className);

    const checkEl = document.getElementById('check-confirm-paper');
    if (checkEl) {
        checkEl.checked = false;
        onPaperCheckChange();
    }

    const listEl = document.getElementById('modal-sentences-list');
    listEl.innerHTML = '';

    if (currentStudent.wrongQuestionIds.length === 0) {
        listEl.innerHTML = '<div class="sentence-card">🎉 本次段考 100 分滿分全對，太棒了！無須抄寫錯題主句。</div>';
    } else {
        currentStudent.wrongQuestionIds.forEach(id => {
            let qData = currentExamData && currentExamData.questions ? currentExamData.questions.find(q => q.id === id) : null;
            const coreText = qData ? qData.coreSentence : `第 ${id} 題核心觀念訂正（請確實抄寫至考卷）`;
            const card = document.createElement('div');
            card.className = 'sentence-card';
            card.innerHTML = `<strong>第 ${id} 題：</strong>${coreText}`;
            listEl.appendChild(card);
        });
    }
}

function onPaperCheckChange() {
    const isChecked = document.getElementById('check-confirm-paper').checked;
    const finishBtn = document.getElementById('btn-final-finish');
    if (isChecked) {
        finishBtn.disabled = false;
        finishBtn.textContent = '✅ 確認無誤，清除個人資料並退出歸位平板 🚀';
    } else {
        finishBtn.disabled = true;
        finishBtn.textContent = '請先勾選上方「我保證已抄寫並訂正考卷」方可清除資料並退出';
    }
}

// 14. 完成並歸位登出（徹底清除平板上所有學生個人資訊、下拉選單與暫存紀錄，留給下一位同學全新空白畫面）
function finishAndReset(showCleanNotice = false) {
    clearInterval(readCooldownTimer);
    secondsRemaining = 0;

    // 關閉所有學生端彈窗與訂正卡，回到乾淨登入頁
    document.getElementById('modal-summary')?.classList.add('hidden');
    document.getElementById('modal-queue')?.classList.add('hidden');
    document.getElementById('modal-confirm-start')?.classList.add('hidden');
    document.getElementById('modal-tablet-identity')?.classList.add('hidden');
    document.getElementById('card-correct')?.classList.add('hidden');
    document.getElementById('card-login')?.classList.remove('hidden');

    // 徹底重置所有輸入欄位與下拉選單（不留上一位學生的姓名、座號或分數；若老師 QR 已指定班級則自動維持該班）
    const defaultClass = dispatchedClassName || '701';
    const classSel = document.getElementById('select-class');
    const seatSel = document.getElementById('select-seat');
    if (classSel) classSel.value = defaultClass;
    initSeatDropdown(defaultClass);
    if (seatSel) seatSel.value = '01';

    const nameEl = document.getElementById('input-name');
    const scoreEl = document.getElementById('input-score');
    if (nameEl) nameEl.value = '';
    if (scoreEl) scoreEl.value = '';

    const checkConfirm = document.getElementById('check-confirm-paper');
    if (checkConfirm) checkConfirm.checked = false;
    const checkSingle = document.getElementById('check-single-paper');
    if (checkSingle) checkSingle.checked = false;

    const hintText = document.getElementById('score-calc-hint');
    if (hintText) {
        hintText.textContent = '請輸入成績以自動計算應選錯題數';
        hintText.style.color = '';
    }
    const diffHint = document.getElementById('wrong-diff-hint');
    if (diffHint) {
        diffHint.className = 'wrong-diff-hint';
        diffHint.textContent = '請依上方應選題數點選您的錯題題號';
    }

    document.getElementById('bubble-section')?.classList.add('hidden');
    const startBtn = document.getElementById('btn-start-correct');
    if (startBtn) startBtn.disabled = true;

    // 清空記憶體內所有個人狀態
    if (bgProgressSyncTimer) {
        clearTimeout(bgProgressSyncTimer);
        bgProgressSyncTimer = null;
    }
    currentStudent.className = defaultClass;
    currentStudent.seat = '01';
    currentStudent.name = '';
    currentStudent.score = 0;
    currentStudent.expectedWrongCount = 0;
    currentStudent.wrongQuestionIds = [];
    currentStudent.scoreMismatchFlag = false;
    currentStudent.isReturned = false;
    currentStudent.returnNote = '';
    pendingCloudResumeData = null;
    correctedStatusMap = {};
    activeWrongIndex = 0;
    document.getElementById('return-note-banner')?.classList.add('hidden');
    const revTip = document.getElementById('reverse-select-tip');
    if (revTip) revTip.textContent = '';

    // 徹底刪除本機暫存之學生身分與時間戳
    clearTabletStudentSession();

    renderPaletteGrid();
    window.scrollTo({ top: 0, behavior: 'smooth' });

    if (showCleanNotice) {
        alert('✅ 已徹底清除您的姓名、座號、成績與訂正畫面！\n\n現在請關閉平板螢幕，並依座號放回充電車插槽歸位，下一位同學打開就是全新的空白頁面喔！');
    }
}

// ==========================================================================
// 14.5 跑班平板車四重防護（40 分鐘超時自動清空 ＋ 誤重整自動續寫 ＋ 點亮換人防呆門禁）
// ==========================================================================
const TABLET_SESSION_KEY = 'EXAM_REVIEW_STUDENT_SESSION';
const TABLET_TS_KEY = 'EXAM_REVIEW_STUDENT_TS';
const TABLET_DRAFT_KEY = 'EXAM_REVIEW_DRAFT_STATE';
const TABLET_TIMEOUT_MINUTES = 40;

function saveTabletStudentSession() {
    try {
        const info = {
            className: currentStudent.className,
            seat: currentStudent.seat,
            name: currentStudent.name
        };
        localStorage.setItem(TABLET_SESSION_KEY, JSON.stringify(info));
        localStorage.setItem(TABLET_TS_KEY, String(Date.now()));
    } catch (e) {}
}

function saveCorrectionDraft() {
    if (!currentStudent.name || !currentStudent.wrongQuestionIds.length) return;
    try {
        const draft = {
            examId: currentStudent.examId,
            className: currentStudent.className,
            seat: currentStudent.seat,
            name: currentStudent.name,
            score: currentStudent.score,
            expectedLostPoints: currentStudent.expectedLostPoints,
            expectedWrongCount: currentStudent.expectedWrongCount,
            wrongQuestionIds: currentStudent.wrongQuestionIds,
            correctedStatusMap: correctedStatusMap,
            activeWrongIndex: activeWrongIndex,
            isReturned: !!currentStudent.isReturned,
            returnNote: currentStudent.returnNote || ''
        };
        localStorage.setItem(TABLET_DRAFT_KEY, JSON.stringify(draft));
        localStorage.setItem(TABLET_TS_KEY, String(Date.now()));
    } catch (e) {}
}

function clearTabletStudentSession() {
    try {
        localStorage.removeItem(TABLET_SESSION_KEY);
        localStorage.removeItem(TABLET_TS_KEY);
        localStorage.removeItem(TABLET_DRAFT_KEY);
    } catch (e) {}
}

function restoreDraftIfPresent() {
    try {
        const raw = localStorage.getItem(TABLET_DRAFT_KEY);
        if (!raw) return false;
        const d = JSON.parse(raw);
        if (!d || !d.name || !Array.isArray(d.wrongQuestionIds) || d.wrongQuestionIds.length === 0) return false;
        // 若已經全部做完，不重複還原訂正卡
        if (d.examId && d.examId !== currentStudent.examId) loadExamPreset(d.examId);
        currentStudent.className = d.className || '701';
        initSeatDropdown(currentStudent.className);
        currentStudent.seat = d.seat || '01';
        currentStudent.name = d.name;
        currentStudent.score = d.score;
        currentStudent.expectedLostPoints = d.expectedLostPoints;
        currentStudent.expectedWrongCount = d.expectedWrongCount;
        currentStudent.wrongQuestionIds = d.wrongQuestionIds;
        currentStudent.isReturned = !!d.isReturned;
        currentStudent.returnNote = d.returnNote || '';
        correctedStatusMap = d.correctedStatusMap || {};
        const firstUnfinished = d.wrongQuestionIds.findIndex(id => !(correctedStatusMap[id] && correctedStatusMap[id].done));
        activeWrongIndex = firstUnfinished !== -1 ? firstUnfinished : Math.min(d.activeWrongIndex || 0, d.wrongQuestionIds.length - 1);

        document.getElementById('card-login')?.classList.add('hidden');
        document.getElementById('card-correct')?.classList.remove('hidden');
        document.getElementById('tag-student').textContent = `${currentStudent.className}班 ${currentStudent.seat}號 ${currentStudent.name}`;
        document.getElementById('tag-score').textContent = currentStudent.score;
        renderReturnNoteBanner();
        renderCorrectCircleNav();
        updateStudentProgressStrip();
        loadActiveQuestion();
        prefetchStudentClassStats(currentStudent.examId, currentStudent.className);
        return true;
    } catch (e) {
        return false;
    }
}

function checkTabletSessionGuardrail() {
    if (!isStudentOnlyMode) return;
    try {
        const rawInfo = localStorage.getItem(TABLET_SESSION_KEY);
        const rawTs = localStorage.getItem(TABLET_TS_KEY);
        if (!rawInfo || !rawTs) return;

        const elapsedMin = (Date.now() - parseInt(rawTs, 10)) / (1000 * 60);
        // 超過 40 分鐘（換班推車）：靜默自動清空，完全不留上一班紀錄
        if (isNaN(elapsedMin) || elapsedMin > TABLET_TIMEOUT_MINUTES) {
            clearTabletStudentSession();
            finishAndReset(false);
            return;
        }

        // 40 分鐘內且有上一生殘留：跳出換人防呆門禁（若為同生誤重整，點續用會無縫恢復訂正進度！）
        const prev = JSON.parse(rawInfo);
        if (prev && prev.name) {
            const tagEl = document.getElementById('tablet-prev-student-tag');
            if (tagEl) {
                tagEl.textContent = `${prev.className || ''} 班 ${prev.seat || ''} 號 ${prev.name}`;
            }
            document.getElementById('modal-tablet-identity')?.classList.remove('hidden');
        }
    } catch (e) {
        clearTabletStudentSession();
    }
}

function confirmNewTabletStudent() {
    finishAndReset(false);
}

function confirmSameTabletStudent() {
    try { localStorage.setItem(TABLET_TS_KEY, String(Date.now())); } catch (e) {}
    document.getElementById('modal-tablet-identity')?.classList.add('hidden');
    // 若剛剛是誤觸重新整理停在登入頁，自動幫學生無縫接續剛才做到一半的錯題進度！
    const correctCard = document.getElementById('card-correct');
    if (correctCard && correctCard.classList.contains('hidden')) {
        restoreDraftIfPresent();
    }
}

// 學生重新點亮平板螢幕或切回分頁時，自動檢查是否超過 40 分鐘或換人
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isStudentOnlyMode) {
        checkTabletSessionGuardrail();
    }
});

// 15. 主選單視圖切換 (含密碼防呆保護)
function switchMainView(viewName) {
    if (isStudentOnlyMode && viewName !== 'student') {
        alert('⚠️ 權限受限：學生訂正端僅可操作訂正視窗。');
        return;
    }

    // 教師設定防呆密碼（若尚未解鎖；已通過全螢幕 8088 驗證者自動放行）
    if (viewName === 'settings' && !isTeacherUnlocked) {
        if (sessionStorage.getItem('bio_teacher_auth_passed') === 'true') {
            isTeacherUnlocked = true;
        } else {
            openTeacherSettingsPinModal();
            return;
        }
    }

    document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.view-section').forEach(s => s.classList.remove('active'));

    if (viewName === 'student') {
        document.getElementById('btn-student-view').classList.add('active');
        document.getElementById('view-student').classList.add('active');
    } else if (viewName === 'dashboard') {
        document.getElementById('btn-dashboard-view').classList.add('active');
        document.getElementById('view-dashboard').classList.add('active');
        refreshDashboardData();
    } else if (viewName === 'settings') {
        document.getElementById('btn-settings-view').classList.add('active');
        document.getElementById('view-settings').classList.add('active');
        loadClassStatsForTeacher();
    }
}

// 16. 請假與全班儀表板管理（按考次＋班級隔離，並支援雲端同步）
function loadAbsentConfig() {
    const prefix = getDashboardStoragePrefix();
    const raw = localStorage.getItem(`gas_absent_seats_${prefix}`) || '';
    absentSeatsSet.clear();
    raw.split(',').forEach(s => {
        const trimmed = s.trim();
        if (trimmed && !isNaN(trimmed)) absentSeatsSet.add(String(parseInt(trimmed, 10)).padStart(2, '0'));
    });
    const input = document.getElementById('dash-absent-input');
    if (input) input.value = Array.from(absentSeatsSet).sort().join(', ');
}

function saveAbsentConfig() {
    const prefix = getDashboardStoragePrefix();
    const arr = Array.from(absentSeatsSet).sort();
    localStorage.setItem(`gas_absent_seats_${prefix}`, arr.join(', '));
    const input = document.getElementById('dash-absent-input');
    if (input) input.value = arr.join(', ');
}

function onAbsentInputChange() {
    const input = document.getElementById('dash-absent-input').value;
    absentSeatsSet.clear();
    input.split(',').forEach(s => {
        const trimmed = s.trim();
        if (trimmed && !isNaN(trimmed)) {
            absentSeatsSet.add(String(parseInt(trimmed, 10)).padStart(2, '0'));
        }
    });
    saveAbsentConfig();
    updateDashboardStats(lastDashboardCompletedCount);
    markInspectionChanged();
}

// 教師查核紙本狀態管理（按考次＋班級隔離）
function loadInspectedConfig() {
    const prefix = getDashboardStoragePrefix();
    const raw = localStorage.getItem(`gas_inspected_seats_${prefix}`) || '';
    inspectedSeatsSet.clear();
    raw.split(',').forEach(s => {
        const trimmed = s.trim();
        if (trimmed && !isNaN(trimmed)) inspectedSeatsSet.add(String(parseInt(trimmed, 10)).padStart(2, '0'));
    });
}

function saveInspectedConfig() {
    const prefix = getDashboardStoragePrefix();
    const arr = Array.from(inspectedSeatsSet).sort();
    localStorage.setItem(`gas_inspected_seats_${prefix}`, arr.join(', '));
}

// 儀表板切換考次或班級（切換前若有未回傳雲端之查核／請假變更，主動詢問並先回傳原班資料防遺失）
function onDashboardFilterChange() {
    const examSel = document.getElementById('dash-exam-select');
    const classSel = document.getElementById('dash-class-select');
    const newExam = examSel?.value || currentStudent.examId;
    const newClass = classSel?.value || '701';

    if (hasUnsyncedInspections && (newExam !== activeDashboardExamId || newClass !== activeDashboardClass)) {
        const ok = confirm(`⚠️ 您在 ${activeDashboardClass} 班尚有未回傳雲端的紙本查核／請假紀錄！\n\n• 按「確定」：自動先回傳 ${activeDashboardClass} 班紀錄，再切換至 ${newClass} 班\n• 按「取消」：先留在 ${activeDashboardClass} 班`);
        if (!ok) {
            if (examSel) examSel.value = activeDashboardExamId;
            if (classSel) classSel.value = activeDashboardClass;
            return;
        }
        syncInspectedToGAS(true, activeDashboardExamId, activeDashboardClass);
        hasUnsyncedInspections = false;
    }

    activeDashboardExamId = newExam;
    activeDashboardClass = newClass;
    syncClassSelectors(newClass);
    loadExamPreset(newExam);
    loadAbsentConfig();
    loadInspectedConfig();
    initDashboardMatrix();
    updateInspectionSyncUI('idle');
    refreshDashboardData();
}

// 初始化儀表板座號方格 (自動依班級實際人數建立，包含學生作答狀態 + 老師查核小圓圈徽章)
function initDashboardMatrix() {
    const matrix = document.getElementById('dash-seats-matrix');
    matrix.innerHTML = '';
    const activeTotal = getClassSizeFor(getActiveClassName());
    for (let i = 1; i <= activeTotal; i++) {
        const val = String(i).padStart(2, '0');
        const box = document.createElement('div');
        box.className = 'seat-box';
        box.id = `matrix-seat-${val}`;

        const seatText = document.createElement('span');
        seatText.className = 'seat-num-text';
        seatText.textContent = val;
        box.appendChild(seatText);

        const progTag = document.createElement('span');
        progTag.className = 'seat-prog-tag';
        progTag.id = `seat-prog-${val}`;
        box.appendChild(progTag);

        const badge = document.createElement('span');
        badge.className = 'inspect-mini-badge';
        badge.id = `inspect-badge-${val}`;
        badge.title = '老師查核紙本考卷註記（點擊切換）';
        badge.onclick = (e) => {
            e.stopPropagation();
            toggleSeatInspectionBadge(val);
        };
        badge.textContent = inspectedSeatsSet.has(val) ? '👁️' : '';
        if (inspectedSeatsSet.has(val)) badge.classList.add('done');
        box.appendChild(badge);

        box.onclick = () => openStudentInspectModal(val);

        matrix.appendChild(box);
    }
    updateDashboardStats(lastDashboardCompletedCount);
}

function toggleSeatInspectionBadge(seatVal) {
    if (inspectedSeatsSet.has(seatVal)) {
        inspectedSeatsSet.delete(seatVal);
    } else {
        inspectedSeatsSet.add(seatVal);
    }
    saveInspectedConfig();
    updateDashboardStats(lastDashboardCompletedCount);
    markInspectionChanged();
}

function updateInspectionUI(seatVal) {
    const badge = document.getElementById(`inspect-badge-${seatVal}`);
    if (badge) {
        if (inspectedSeatsSet.has(seatVal)) {
            badge.classList.add('done');
            badge.textContent = '👁️';
        } else {
            badge.classList.remove('done');
            badge.textContent = '';
        }
    }
    document.getElementById('dash-inspected-count').textContent = `${inspectedSeatsSet.size} / ${getClassSizeFor(getActiveClassName())} 人`;
}

function openStudentInspectModal(seatVal) {
    inspectingSeatVal = seatVal;
    const cls = getActiveClassName();
    const rec = dashboardRecordsMap[seatVal];

    const namePart = rec && rec.name ? ` ${rec.name}` : '';
    document.getElementById('inspect-title').textContent = `${cls} 班 ${seatVal} 號${namePart} 紙本訂正查核`;

    const subtitleEl = document.getElementById('inspect-subtitle');
    if (rec) {
        // 🔒 依成績保密法規：大螢幕投影查核視窗絕不顯示學生個人分數！
        const doneCnt = rec.done ? rec.wrongCount : (rec.doneCount || 0);
        subtitleEl.textContent = `訂正進度：已完成 ${doneCnt} / ${rec.wrongCount} 題 ｜ 狀態：${rec.status || '已完成訂正'}`;
    } else {
        subtitleEl.textContent = '狀態：尚未送出線上訂正紀錄（您仍可直接預先標記紙本查核）';
    }

    const returnBtn = document.getElementById('btn-return-revision');
    if (returnBtn) {
        returnBtn.disabled = !rec;
        returnBtn.style.opacity = rec ? '1' : '0.45';
        returnBtn.title = rec ? '將此生退回補訂正並留下簡短提醒（下次登入自動顯示）' : '該生尚未建立雲端訂正紀錄';
    }

    const btn = document.getElementById('btn-toggle-inspect');
    if (inspectedSeatsSet.has(seatVal)) {
        btn.textContent = '✅ 已查核完成（點擊可取消）';
        btn.className = 'btn-success';
    } else {
        btn.textContent = '👁️ 點擊標記為：老師已查核紙本考卷';
        btn.className = 'btn-primary';
    }

    const listEl = document.getElementById('inspect-cores-list');
    listEl.innerHTML = '';

    // 若該生目前為「退回補訂正」狀態，顯示老師留下的退回提醒
    if (rec && rec.returned) {
        const retBox = document.createElement('div');
        retBox.style.cssText = 'background:#faf5ff; border:1.5px solid #a855f7; color:#6b21a8; border-radius:8px; padding:8px 12px; margin-bottom:10px; font-size:0.86rem; font-weight:700;';
        retBox.textContent = `↩️ 目前為「退回補訂正」狀態：${rec.returnNote || '請學生補完紙本後重新送交'}`;
        listEl.appendChild(retBox);
    }

    // 若學生登入時觸發過成績核對提醒，優先於老師查核視窗顯示低調提示（仍絕不顯示分數）
    if (rec && rec.cores && rec.cores.indexOf('與隱藏核對庫略有出入') > -1) {
        const flagBox = document.createElement('div');
        flagBox.className = 'mismatch-flag-tag';
        flagBox.style.cssText = 'display:block; margin-bottom:10px; padding:8px 12px;';
        flagBox.textContent = '⚠️ 系統提醒：該生登入時姓名或成績與隱藏核對庫略有出入，查核紙本時請順便確認！';
        listEl.appendChild(flagBox);
    }

    if (!rec) {
        const emptyCard = document.createElement('div');
        emptyCard.className = 'sentence-card';
        emptyCard.textContent = '該座號目前尚未在雲端登錄線上訂正紀錄。若學生已於紙本訂正完畢，您仍可直接點擊下方按鈕標記「老師已查核」並同步至試算表。';
        listEl.appendChild(emptyCard);
    } else if (rec.wrongCount === 0 || (!rec.wrongQuestions?.length && !rec.cores)) {
        const fullCard = document.createElement('div');
        fullCard.className = 'sentence-card';
        fullCard.textContent = '🎉 該生本次段考滿分全對，無錯題須訂正！';
        listEl.appendChild(fullCard);
    } else {
        // 1. 優先顯示標準解答核心主句對照（含每題已完成／未完成標記，方便老師分段查核低分學生！）
        let refWrongIds = Array.isArray(rec.wrongQuestions) ? rec.wrongQuestions.slice() : [];
        if (refWrongIds.length === 0 && rec.cores) {
            const matches = rec.cores.match(/\[第(\d+)題\]/g) || [];
            matches.forEach(m => {
                const n = parseInt(m.replace(/\D/g, ''), 10);
                if (!isNaN(n) && !refWrongIds.includes(n)) refWrongIds.push(n);
            });
        }
        const doneIdSet = new Set(
            rec.done
                ? refWrongIds
                : (Array.isArray(rec.doneQuestions) ? rec.doneQuestions.map(n => parseInt(n, 10)) : [])
        );
        if (refWrongIds.length > 0) {
            const refHeader = document.createElement('div');
            refHeader.style.cssText = 'font-weight:700; color:#047857; font-size:0.9rem; margin:4px 0 6px;';
            refHeader.textContent = `📌 本生錯題標準核心主句（共 ${refWrongIds.length} 題，已完成 ${doneIdSet.size} 題）：`;
            listEl.appendChild(refHeader);

            refWrongIds.forEach(id => {
                const qData = currentExamData && currentExamData.questions ? currentExamData.questions.find(q => q.id === id) : null;
                const coreText = qData ? qData.coreSentence : `第 ${id} 題核心概念重點。`;
                const isQDone = doneIdSet.has(id);
                const item = document.createElement('div');
                item.className = 'sentence-card';
                item.style.borderLeftColor = isQDone ? '#10b981' : '#f87171';
                const statusBadge = document.createElement('span');
                statusBadge.className = isQDone ? 'inspect-q-status done' : 'inspect-q-status todo';
                statusBadge.textContent = isQDone ? '✅ 已完成' : '⏳ 未完成';
                item.appendChild(statusBadge);
                const strong = document.createElement('strong');
                strong.textContent = `第 ${id} 題：`;
                item.appendChild(strong);
                item.appendChild(document.createTextNode(coreText));
                listEl.appendChild(item);
            });
        }

        // 2. 若該生紀錄含額外線上文字備註（例如舊版資料），一併呈現參考
        if (rec.cores && rec.cores.trim() && rec.cores.indexOf('已完成紙本抄寫訂正') === -1 && rec.cores.indexOf('正在逐題研讀') === -1) {
            const stuHeader = document.createElement('div');
            stuHeader.style.cssText = 'font-weight:700; color:#1e3a8a; font-size:0.86rem; margin:12px 0 6px;';
            stuHeader.textContent = '✍️ 學生線上填寫備註：';
            listEl.appendChild(stuHeader);

            rec.cores.split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach(line => {
                const item = document.createElement('div');
                item.className = 'sentence-card';
                item.textContent = line;
                listEl.appendChild(item);
            });
        }
    }

    document.getElementById('modal-inspect').classList.remove('hidden');
}

function toggleCurrentSeatInspection() {
    if (!inspectingSeatVal) return;
    toggleSeatInspectionBadge(inspectingSeatVal);
    openStudentInspectModal(inspectingSeatVal);
}

function closeInspectModal() {
    document.getElementById('modal-inspect').classList.add('hidden');
}

// 教師於查核彈窗點擊「↩️ 退回補訂正」
function returnCurrentSeatForRevision() {
    if (!inspectingSeatVal) return;
    const seatVal = inspectingSeatVal;
    const cls = getActiveClassName();
    const rec = dashboardRecordsMap[seatVal];
    if (!rec) {
        alert('該座號尚未建立雲端訂正紀錄，無法退回喔！');
        return;
    }

    const note = prompt(
        `確定要將 ${cls} 班 ${seatVal} 號（${rec.name || ''}）退回補訂正嗎？\n\n請輸入給學生的簡短提醒（可留空，例如：第 12、18 題主句漏抄，請補寫）：`,
        rec.returnNote || ''
    );
    if (note === null) return; // 老師按取消

    const trimmedNote = note.trim();
    const examId = activeDashboardExamId || currentStudent.examId || '11501_2';

    // 先即時更新本機畫面狀態
    rec.done = false;
    rec.returned = true;
    rec.status = '退回補訂正';
    rec.returnNote = trimmedNote || '請依老師紙本指示補完訂正後重新送交';
    if (inspectedSeatsSet.has(seatVal)) {
        inspectedSeatsSet.delete(seatVal);
        saveInspectedConfig();
    }

    const newCompleted = Object.values(dashboardRecordsMap).filter(r => r && r.done).length;
    updateDashboardStats(newCompleted);

    if (!gasAppUrl) {
        alert(`✅ 已於本機標記 ${cls} 班 ${seatVal} 號為「退回補訂正」。`);
        closeInspectModal();
        return;
    }

    const btn = document.getElementById('btn-return-revision');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 正在退回...';
    }

    fetch(gasAppUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'returnCorrection',
            examId: examId,
            className: cls,
            seat: seatVal,
            returnNote: trimmedNote,
            clearDone: false
        })
    }).then(() => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '↩️ 退回補訂正';
        }
        alert(`↩️ 已成功將 ${cls} 班 ${seatVal} 號退回補訂正！\n\n• 儀表板座號已轉為紫色「退回補訂正」\n• 該生下次登入點「☁️ 一鍵續作上次進度」就會立刻看到您的提醒並補寫！`);
        closeInspectModal();
    }).catch(() => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '↩️ 退回補訂正';
        }
        alert('⚠️ 網路暫時異常，退回指令可能未送達，請稍後再試一次。');
    });
}

// 更新儀表板統計與繳交率
function updateDashboardStats(completedCount = 0) {
    lastDashboardCompletedCount = completedCount;
    const total = getClassSizeFor(getActiveClassName());
    const absentCount = absentSeatsSet.size;
    const actualRequired = Math.max(1, total - absentCount);
    const subRate = Math.round((completedCount / actualRequired) * 100);

    document.getElementById('stat-total-students').textContent = total;
    document.getElementById('stat-absent-count').textContent = absentCount;
    document.getElementById('stat-actual-required').textContent = actualRequired;

    document.getElementById('dash-completed-count').textContent = `${completedCount} / ${actualRequired} 人`;
    document.getElementById('dash-submission-rate').textContent = `${subRate}%`;
    document.getElementById('dash-inspected-count').textContent = `${inspectedSeatsSet.size} / ${total} 人`;

    const fill = document.getElementById('dash-progress-fill');
    if (fill) fill.style.width = `${Math.min(100, subRate)}%`;

    const unsubmittedSeats = [];
    const uninspectedSeats = [];

    for (let i = 1; i <= total; i++) {
        const val = String(i).padStart(2, '0');
        const box = document.getElementById(`matrix-seat-${val}`);
        const progTag = document.getElementById(`seat-prog-${val}`);
        const rec = dashboardRecordsMap[val];
        const hasFlag = !!(rec && rec.cores && rec.cores.indexOf('與隱藏核對庫略有出入') > -1);

        if (absentSeatsSet.has(val)) {
            if (box) box.className = 'seat-box status-absent';
            if (progTag) progTag.textContent = '請假';
        } else if (rec && rec.done) {
            if (box) box.className = hasFlag ? 'seat-box status-done needs-check' : 'seat-box status-done';
            if (progTag) progTag.textContent = '';
            if (!inspectedSeatsSet.has(val)) uninspectedSeats.push(val);
        } else if (rec && rec.returned) {
            if (box) box.className = hasFlag ? 'seat-box status-returned needs-check' : 'seat-box status-returned';
            const dCnt = rec.doneCount || 0;
            const wCnt = rec.wrongCount || 0;
            if (progTag) progTag.textContent = wCnt > 0 ? `↩️${dCnt}/${wCnt}` : '↩️退回';
            unsubmittedSeats.push(`${val}(退回)`);
        } else if (rec) {
            if (box) box.className = hasFlag ? 'seat-box status-correcting needs-check' : 'seat-box status-correcting';
            const dCnt = rec.doneCount || 0;
            const wCnt = rec.wrongCount || 0;
            if (progTag) progTag.textContent = wCnt > 0 ? `${dCnt}/${wCnt}` : '訂正中';
            unsubmittedSeats.push(wCnt > 0 ? `${val}(${dCnt}/${wCnt})` : `${val}(訂正中)`);
        } else {
            if (box) box.className = 'seat-box';
            if (progTag) progTag.textContent = '';
            unsubmittedSeats.push(val);
        }
        updateInspectionUI(val);
    }

    // 即時更新「尚未完成（未交）」與「已交但老師尚未查核」座號清單
    const unsubEl = document.getElementById('dash-unsubmitted-list');
    if (unsubEl) {
        unsubEl.textContent = unsubmittedSeats.length === 0
            ? '🎉 全班實到同學皆已完成訂正！'
            : `共 ${unsubmittedSeats.length} 人：${unsubmittedSeats.join('、')}`;
    }
    const uninspEl = document.getElementById('dash-uninspected-list');
    if (uninspEl) {
        uninspEl.textContent = uninspectedSeats.length === 0
            ? (completedCount > 0 ? '✅ 已完成訂正之同學皆已查核完畢！' : '尚無待查核名單')
            : `共 ${uninspectedSeats.length} 人：${uninspectedSeats.join('、')}`;
    }
}

function toggleClassAvgPrivacy() {
    isAvgHidden = !isAvgHidden;
    renderClassAvgDisplay();
}

function renderClassAvgDisplay() {
    const avgEl = document.getElementById('dash-avg-score');
    const btn = document.getElementById('btn-toggle-avg');
    if (avgEl) {
        avgEl.textContent = isAvgHidden ? '*** 分' : `${cachedClassAvg || 0} 分`;
    }
    if (btn) {
        btn.textContent = isAvgHidden ? '👁️' : '🙈';
        btn.title = isAvgHidden ? '點擊顯示全班平均' : '點擊隱藏全班平均（防投影曝光）';
    }
}

function refreshDashboardData() {
    const cls = getActiveClassName();
    const examId = currentStudent.examId || '11501_2';
    syncClassSelectors(cls);

    if (!gasAppUrl) {
        dashboardRecordsMap = {};
        updateDashboardStats(0);
        document.getElementById('dash-avg-score').textContent = '0 分';
        return;
    }

    // 請求序號與時間戳記：徹底防堵「舊的 server 回應較晚抵達、覆蓋掉新的查核或切班資料」
    const reqSeq = ++dashboardFetchSeq;
    const reqStartedAt = Date.now();
    const reqExamId = examId;
    const reqCls = cls;

    const url = `${gasAppUrl}?action=getDashboard&examId=${encodeURIComponent(examId)}&class=${encodeURIComponent(cls)}`;
    fetch(url)
        .then(res => res.json())
        .then(data => {
            // 若期間已發出更新的查詢、或老師已切換班級／考次，直接丟棄這筆過期回應！
            if (reqSeq !== dashboardFetchSeq || reqCls !== getActiveClassName() || reqExamId !== (currentStudent.examId || '11501_2')) {
                return;
            }
            if (data && data.status === 'success') {
                // 1. 重建該班真實學生紀錄對照表
                dashboardRecordsMap = {};
                if (Array.isArray(data.records)) {
                    data.records.forEach(r => {
                        const paddedSeat = String(r.seat).padStart(2, '0');
                        dashboardRecordsMap[paddedSeat] = Object.assign({}, r, { seat: paddedSeat });
                    });
                }

                // 2. 嚴格防舊覆蓋新：依「考次_班級」獨立判定，確保切班不互相干擾，且本班剛寫入未滿 8 秒絕不讓舊雲端資料覆蓋新狀態！
                const targetKey = `${reqExamId}_${reqCls}`;
                const lastEditForKey = lastInspectionEditedByKey[targetKey] || 0;
                const lastSyncForKey = lastInspectionSyncCompletedByKey[targetKey] || 0;
                const isSyncingThisKey = !!syncingKeysMap[targetKey];
                const canAcceptServerInspection =
                    !hasUnsyncedInspections &&
                    !isSyncingThisKey &&
                    reqStartedAt > lastEditForKey &&
                    reqStartedAt > (lastSyncForKey + 8000);

                if (canAcceptServerInspection) {
                    if (Array.isArray(data.inspectedSeats)) {
                        inspectedSeatsSet.clear();
                        data.inspectedSeats.forEach(s => {
                            if (s) inspectedSeatsSet.add(String(s).padStart(2, '0'));
                        });
                        saveInspectedConfig();
                    }
                    if (Array.isArray(data.absentSeats)) {
                        absentSeatsSet.clear();
                        data.absentSeats.forEach(s => {
                            if (s) absentSeatsSet.add(String(s).padStart(2, '0'));
                        });
                        saveAbsentConfig();
                    }
                }

                // 3. 更新進度、平均分數與座號矩陣
                updateDashboardStats(data.completedCount || 0);
                cachedClassAvg = data.avgScore || 0;
                renderClassAvgDisplay();

                // 4. 更新 Top 5 易錯題標靶
                const errorUl = document.getElementById('dash-top-errors');
                errorUl.innerHTML = '';
                if (data.topErrors && data.topErrors.length > 0) {
                    data.topErrors.forEach(err => {
                        const li = document.createElement('li');
                        li.className = 'error-item';
                        li.innerHTML = `<span class="q-tag">第 ${err.id} 題</span> <span>錯題次數：<strong>${err.count}</strong> 人</span>`;
                        errorUl.appendChild(li);
                    });
                } else {
                    errorUl.innerHTML = '<li class="empty-msg">尚無學生送出錯題資料...</li>';
                }
            }
        }).catch(err => console.log('儀表板輪詢:', err));
}

// 17. 教師後台自訂題數與配分模式 UI 聯動
function loadTeacherSettingsUI() {
    const dispatchSel = document.getElementById('cfg-dispatch-exam');
    if (dispatchSel && currentStudent.examId) {
        dispatchSel.value = currentStudent.examId;
    }
    document.getElementById('cfg-total-questions').value = examConfig.totalQuestions;
    document.getElementById('cfg-score-mode').value = examConfig.scoreMode;
    document.getElementById('cfg-score-per-q').value = examConfig.scorePerQ;
    document.getElementById('cfg-split-cut').value = examConfig.splitCut;
    document.getElementById('cfg-split-p1').value = examConfig.splitP1;
    document.getElementById('cfg-split-p2').value = examConfig.splitP2;

    const rawCool = parseInt(localStorage.getItem('gas_cooldown_sec'));
    const coolSec = isNaN(rawCool) ? 10 : rawCool;
    document.getElementById('setting-cooldown').value = coolSec;
    document.getElementById('setting-class-size').value = classSize;
    if (document.getElementById('setting-gas-url')) {
        document.getElementById('setting-gas-url').value = gasAppUrl;
    }

    onScoreModeChange();
    onCustomConfigChange();
}

function onScoreModeChange() {
    const mode = document.getElementById('cfg-score-mode').value;
    const equalWrap = document.getElementById('mode-equal-wrap');
    const splitWrap = document.getElementById('mode-split-wrap');

    if (mode === 'equal') {
        equalWrap.classList.remove('hidden');
        splitWrap.classList.add('hidden');
    } else {
        equalWrap.classList.add('hidden');
        splitWrap.classList.remove('hidden');
    }
    onCustomConfigChange();
}

function onCustomConfigChange() {
    const totalQ = parseInt(document.getElementById('cfg-total-questions').value) || 40;
    const mode = document.getElementById('cfg-score-mode').value;

    if (mode === 'equal') {
        const p = parseFloat(document.getElementById('cfg-score-per-q').value) || 2.5;
        const totalScore = Math.round(totalQ * p * 10) / 10;
        document.getElementById('cfg-equal-total-calc').textContent = `${totalQ} 題 × ${p} 分 = ${totalScore} 分 (滿分100)`;
        if (totalScore !== 100) {
            document.getElementById('cfg-equal-total-calc').style.color = '#EF4444';
        } else {
            document.getElementById('cfg-equal-total-calc').style.color = '#1E3A8A';
        }
    } else {
        const cut = parseInt(document.getElementById('cfg-split-cut').value) || 10;
        const p1 = parseFloat(document.getElementById('cfg-split-p1').value) || 3.0;
        const p2 = parseFloat(document.getElementById('cfg-split-p2').value) || 2.0;
        const rest = Math.max(0, totalQ - cut);
        const totalScore = Math.round((cut * p1 + rest * p2) * 10) / 10;
        document.getElementById('cfg-split-total-calc').textContent = `${cut}題×${p1}分 + ${rest}題×${p2}分 = ${totalScore} 分 (滿分100)`;
        if (totalScore !== 100) {
            document.getElementById('cfg-split-total-calc').style.color = '#EF4444';
        } else {
            document.getElementById('cfg-split-total-calc').style.color = '#1E3A8A';
        }
    }
}

// 儲存教師設定
function saveSettings() {
    const totalQ = parseInt(document.getElementById('cfg-total-questions').value) || 40;
    const mode = document.getElementById('cfg-score-mode').value;
    const scorePerQ = parseFloat(document.getElementById('cfg-score-per-q').value) || 2.5;
    const splitCut = parseInt(document.getElementById('cfg-split-cut').value) || 10;
    const splitP1 = parseFloat(document.getElementById('cfg-split-p1').value) || 3.0;
    const splitP2 = parseFloat(document.getElementById('cfg-split-p2').value) || 2.0;

    const dispatchUnit = document.getElementById('cfg-dispatch-exam')?.value || currentStudent.examId;
    if (dispatchUnit) {
        currentStudent.examId = dispatchUnit;
        localStorage.setItem('cfg_dispatch_exam', dispatchUnit);
    }
    const rawCool = parseInt(document.getElementById('setting-cooldown').value);
    const coolSec = isNaN(rawCool) ? 10 : rawCool;
    const size = parseInt(document.getElementById('setting-class-size').value) || 35;
    const url = document.getElementById('setting-gas-url').value.trim();

    examConfig.totalQuestions = totalQ;
    examConfig.scoreMode = mode;
    examConfig.scorePerQ = scorePerQ;
    examConfig.splitCut = splitCut;
    examConfig.splitP1 = splitP1;
    examConfig.splitP2 = splitP2;

    localStorage.setItem('cfg_total_q', totalQ);
    localStorage.setItem('cfg_score_mode', mode);
    localStorage.setItem('cfg_score_per_q', scorePerQ);
    localStorage.setItem('cfg_split_cut', splitCut);
    localStorage.setItem('cfg_split_p1', splitP1);
    localStorage.setItem('cfg_split_p2', splitP2);

    localStorage.setItem('gas_cooldown_sec', coolSec);
    localStorage.setItem('gas_class_size', size);
    localStorage.setItem('gas_exam_url', url);

    classSize = size;
    gasAppUrl = url;

    initSeatDropdown();
    renderPaletteGrid();
    initDashboardMatrix();
    onScoreInput();

    alert(`✅ 教師設定已成功套用！\n\n• 總題數：${totalQ} 題\n• 配分模式：${mode === 'equal' ? '均分制 ('+scorePerQ+'分/題)' : '分段配分制'}\n• 學生登入頁已同步更新！`);
}

// 18. QR Code 投影彈窗（自動帶入 ?mode=student&exam=<考次>&class=<班級>，學生掃碼後直接帶入該班級與該班座號人數！）
function openQrModal() {
    const qrSelect = document.getElementById('qr-dispatch-exam');
    if (qrSelect && currentStudent.examId && currentStudent.examId !== 'custom') {
        qrSelect.value = currentStudent.examId;
    }
    // 自動帶入老師目前正在操作之班級（在教師設定頁優先抓「組距班級」如 702，在儀表板優先抓「儀表板班級」）
    const qrClassSel = document.getElementById('qr-dispatch-class');
    if (qrClassSel) {
        const settingsActive = document.getElementById('view-settings')?.classList.contains('active');
        const cfgStatsCls = document.getElementById('cfg-stats-class')?.value;
        const dashCls = document.getElementById('dash-class-select')?.value;
        const preferredCls = (settingsActive && cfgStatsCls) ? cfgStatsCls : (dashCls || currentStudent.className || '701');
        if (preferredCls) qrClassSel.value = preferredCls;
    }
    updateQrModalExam();
    document.getElementById('modal-qr').classList.remove('hidden');
}

function updateQrModalExam() {
    const qrSelect = document.getElementById('qr-dispatch-exam');
    const selectedExam = (qrSelect && qrSelect.value) ? qrSelect.value : (currentStudent.examId || '11501_2');
    const qrClassSel = document.getElementById('qr-dispatch-class');
    const selectedClass = (qrClassSel && qrClassSel.value) ? qrClassSel.value.trim() : '';

    // 同步主頁面選中考次
    if (selectedExam !== currentStudent.examId) {
        loadExamPreset(selectedExam);
    }

    // 帶入教師設定之防秒退秒數 (&cool=X)、指定班級 (&class=702) 與平板車換班清空 (&reset=1)
    const rawCool = parseInt(localStorage.getItem('gas_cooldown_sec'));
    const coolSec = isNaN(rawCool) ? 10 : rawCool;
    const cleanUrl = window.location.href.split('?')[0].split('#')[0].replace(/dashboard\.html$/i, '');
    const classParam = selectedClass ? `&class=${encodeURIComponent(selectedClass)}` : '';
    const studentUrl = `${cleanUrl}?mode=student&exam=${encodeURIComponent(selectedExam)}${classParam}&cool=${coolSec}&reset=1`;

    const qrUrlInput = document.getElementById('qr-url-text');
    if (qrUrlInput) qrUrlInput.value = studentUrl;

    // 優先使用離線本機 qrcode.min.js（0.01 秒出圖、校園網路絕不白圖！）
    const canvasWrap = document.getElementById('qr-code-canvas-wrap');
    const qrImg = document.getElementById('qr-code-img');
    if (canvasWrap && typeof QRCode !== 'undefined') {
        canvasWrap.innerHTML = '';
        canvasWrap.classList.remove('hidden');
        if (qrImg) qrImg.classList.add('hidden');
        new QRCode(canvasWrap, {
            text: studentUrl,
            width: 220,
            height: 220,
            colorDark: '#0f172a',
            colorLight: '#ffffff',
            correctLevel: QRCode.CorrectLevel.M
        });
    } else if (qrImg) {
        qrImg.classList.remove('hidden');
        qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(studentUrl)}`;
    }
}

function closeQrModal() {
    document.getElementById('modal-qr').classList.add('hidden');
}

function copySystemUrl() {
    const qrUrlInput = document.getElementById('qr-url-text');
    qrUrlInput.select();
    document.execCommand('copy');
    alert('📋 學生專用訂正網址已成功複製到剪貼簿！');
}

// 19. 教師設定遮蔽密碼彈窗（統一使用 8088 密碼）
function openTeacherSettingsPinModal() {
    const modal = document.getElementById('modal-settings-pin');
    const input = document.getElementById('input-settings-pin');
    const err = document.getElementById('settings-pin-err');
    if (!modal) return;
    if (err) err.textContent = '';
    if (input) input.value = '';
    modal.classList.remove('hidden');
    if (input) setTimeout(() => input.focus(), 100);
}

function closeTeacherSettingsPinModal() {
    const modal = document.getElementById('modal-settings-pin');
    if (modal) modal.classList.add('hidden');
}

function verifyTeacherSettingsPin() {
    const input = document.getElementById('input-settings-pin');
    const err = document.getElementById('settings-pin-err');
    const entered = input ? input.value.trim() : '';
    const validPin = localStorage.getItem('teacher_global_pin') || '8088';

    if (entered === validPin) {
        isTeacherUnlocked = true;
        sessionStorage.setItem('bio_teacher_auth_passed', 'true');
        closeTeacherSettingsPinModal();
        switchMainView('settings');
    } else {
        if (err) err.textContent = '❌ 密碼不正確，請重新輸入！';
        if (input) {
            input.value = '';
            input.focus();
        }
    }
}

// 20. 教師紙本查核與請假座號：手動一鍵回傳 ＋ 每 4 分鐘靜音自動備份 ＋ 關閉視窗未存檔詢問 ＋ 防舊資料覆蓋新資料
let hasUnsyncedInspections = false;
let isSyncingInspections = false;
const syncingKeysMap = {}; // { "11501_2_701": true }
const lastInspectionEditedByKey = {}; // { "11501_2_701": timestamp }
const lastInspectionSyncCompletedByKey = {}; // { "11501_2_701": timestamp }
let dashboardFetchSeq = 0;
let inspectionAutoSaveInterval = null;
const INSPECTION_AUTOSAVE_MS = 4 * 60 * 1000; // 每 4 分鐘自動背景備份一次（僅有異動時才寫入，不頻繁讀取）

function startInspectionAutoSaveTimer() {
    if (inspectionAutoSaveInterval) clearInterval(inspectionAutoSaveInterval);
    if (isStudentOnlyMode) return;
    inspectionAutoSaveInterval = setInterval(() => {
        if (hasUnsyncedInspections && !isSyncingInspections && gasAppUrl && !isStudentOnlyMode) {
            syncInspectedToGAS(true);
        }
    }, INSPECTION_AUTOSAVE_MS);
}

function getCurrentHHMM() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function updateInspectionSyncUI(state, customTime = '') {
    const topBtn = document.getElementById('btn-sync-inspected');
    const bottomBtn = document.getElementById('btn-sync-inspected-bottom');
    const hintEl = document.getElementById('dash-sync-status-hint');

    if (state === 'idle') {
        if (topBtn) {
            topBtn.disabled = false;
            topBtn.style.background = '#2563eb';
            topBtn.textContent = '☁️ 回傳查核結果';
        }
        if (bottomBtn) {
            bottomBtn.disabled = false;
            bottomBtn.style.background = '#2563eb';
            bottomBtn.textContent = '☁️ 手動回傳查核結果';
        }
        if (hintEl) {
            hintEl.style.color = '#475569';
            hintEl.textContent = '☁️ 有異動時每 4 分鐘自動備份，下課前也可隨時點右側按鈕立即回傳';
        }
    } else if (state === 'dirty') {
        if (topBtn) {
            topBtn.disabled = false;
            topBtn.style.background = '#d97706';
            topBtn.textContent = '☁️ 回傳查核結果（未存 *）';
        }
        if (bottomBtn) {
            bottomBtn.disabled = false;
            bottomBtn.style.background = '#d97706';
            bottomBtn.textContent = '☁️ 立即回傳雲端（未存 *）';
        }
        if (hintEl) {
            hintEl.style.color = '#b45309';
            hintEl.textContent = '⚠️ 有尚未回傳雲端的查核／請假異動（系統每 4 分鐘自動備份，下課前也可隨時點右側立即回傳）';
        }
    } else if (state === 'syncing') {
        if (topBtn) {
            topBtn.disabled = true;
            topBtn.textContent = '⏳ 正在回傳雲端...';
        }
        if (bottomBtn) {
            bottomBtn.disabled = true;
            bottomBtn.textContent = '⏳ 回傳中...';
        }
        if (hintEl) {
            hintEl.style.color = '#1d4ed8';
            hintEl.textContent = '⏳ 正在將查核與請假紀錄回傳至 Google 試算表...';
        }
    } else if (state === 'synced' || state === 'autosaved') {
        const hhmm = customTime || getCurrentHHMM();
        const label = state === 'autosaved' ? `✅ 已於 ${hhmm} 自動備份` : `✅ 已於 ${hhmm} 回傳雲端`;
        if (topBtn) {
            topBtn.disabled = false;
            topBtn.style.background = '#059669';
            topBtn.textContent = label;
        }
        if (bottomBtn) {
            bottomBtn.disabled = false;
            bottomBtn.style.background = '#059669';
            bottomBtn.textContent = `☁️ 再次回傳（${hhmm} 已存）`;
        }
        if (hintEl) {
            hintEl.style.color = '#047857';
            hintEl.textContent = `${label}（可安心離開，後續若有新異動每 4 分鐘也會自動備份）`;
        }
    } else if (state === 'error') {
        if (topBtn) {
            topBtn.disabled = false;
            topBtn.style.background = '#dc2626';
            topBtn.textContent = '⚠️ 回傳失敗，點此重試 *';
        }
        if (bottomBtn) {
            bottomBtn.disabled = false;
            bottomBtn.style.background = '#dc2626';
            bottomBtn.textContent = '⚠️ 重試回傳雲端 *';
        }
        if (hintEl) {
            hintEl.style.color = '#dc2626';
            hintEl.textContent = '⚠️ 網路暫時異常，查核紀錄已先安全暫存於本機，請稍後再按一次回傳。';
        }
    }
}

function markInspectionChanged() {
    hasUnsyncedInspections = true;
    const key = `${activeDashboardExamId || currentStudent.examId || '11501_2'}_${activeDashboardClass || getActiveClassName()}`;
    lastInspectionEditedByKey[key] = Date.now();
    // 不立即狂送雲端請求，先安靜存在本機，等老師下課前手動點「回傳查核結果」或每 4 分鐘自動備份一次！
    updateInspectionSyncUI('dirty');
}

function syncInspectedToGAS(silent = false, overrideExamId = null, overrideClass = null) {
    saveInspectedConfig();
    saveAbsentConfig();

    const examId = overrideExamId || activeDashboardExamId || currentStudent.examId || '11501_2';
    const cls = overrideClass || activeDashboardClass || getActiveClassName();
    const key = `${examId}_${cls}`;
    const inspectedArr = Array.from(inspectedSeatsSet).sort();
    const absentArr = Array.from(absentSeatsSet).sort();
    const syncStartedAt = Date.now();
    const isBackgroundSwitchFlush = !!(overrideExamId || overrideClass);

    isSyncingInspections = true;
    syncingKeysMap[key] = true;
    if (!isBackgroundSwitchFlush) updateInspectionSyncUI('syncing');

    const finishSyncFlag = (ok) => {
        isSyncingInspections = false;
        delete syncingKeysMap[key];
        if (ok) lastInspectionSyncCompletedByKey[key] = Date.now();
        if (isBackgroundSwitchFlush) return;
        const stillCurrent = (examId === activeDashboardExamId && cls === activeDashboardClass);
        if (!stillCurrent) return;
        if (ok) {
            if ((lastInspectionEditedByKey[key] || 0) <= syncStartedAt) {
                hasUnsyncedInspections = false;
                updateInspectionSyncUI(silent ? 'autosaved' : 'synced');
            } else {
                updateInspectionSyncUI('dirty');
            }
        } else {
            updateInspectionSyncUI('error');
        }
    };

    if (!gasAppUrl) {
        finishSyncFlag(true);
        if (!silent) {
            alert(`✅ 已於本機儲存查核進度（已查核 ${inspectedArr.length} 人、請假 ${absentArr.length} 人）。\n（目前未設定 GAS 網址，僅暫存於本機）`);
        }
        return;
    }

    const payload = {
        action: 'syncInspected',
        examId: examId,
        className: cls,
        inspectedSeats: inspectedArr,
        absentSeats: absentArr
    };

    fetch(gasAppUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    }).then(() => {
        finishSyncFlag(true);
        if (!silent) {
            alert(`☁️ 已成功將 ${cls} 班（${examId}）的查核結果回傳至 Google 試算表！\n\n• 👁️ 教師紙本查核：${inspectedArr.length} 人\n• 🏖️ 請假座號：${absentArr.length} 人\n\n現在可以安心關閉儀表板，換任何一台電腦打開都會自動同步！`);
        }
    }).catch(err => {
        console.error('教師查核雲端同步異常:', err);
        finishSyncFlag(false);
        if (!silent) {
            alert('⚠️ 網路同步暫時失敗，進度已先安全儲存在本機，請稍後再按一次「回傳查核結果」。');
        }
    });
}

// 關閉分頁或重新整理防呆：只要尚有未回傳雲端的查核／請假紀錄，瀏覽器將彈出「檔案尚未儲存，是否確定離開？」詢問視窗
window.addEventListener('beforeunload', (e) => {
    if (hasUnsyncedInspections && !isStudentOnlyMode) {
        e.preventDefault();
        e.returnValue = '您尚有未回傳至 Google 試算表的教師紙本查核／請假紀錄，確定要離開嗎？';
        return e.returnValue;
    }
});

// ==========================================================================
// 21. 教師發佈各班段考「11 格官方組距」與「班級平均」＋ 學校成績單一鍵自動辨識
// ==========================================================================
const BRACKET_FIELDS = [
    { key: '100', id: 'brk-100', label: '100' },
    { key: '90-99', id: 'brk-90', label: '90-99' },
    { key: '80-89', id: 'brk-80', label: '80-89' },
    { key: '70-79', id: 'brk-70', label: '70-79' },
    { key: '60-69', id: 'brk-60', label: '60-69' },
    { key: '50-59', id: 'brk-50', label: '50-59' },
    { key: '40-49', id: 'brk-40', label: '40-49' },
    { key: '30-39', id: 'brk-30', label: '30-39' },
    { key: '20-29', id: 'brk-20', label: '20-29' },
    { key: '10-19', id: 'brk-10', label: '10-19' },
    { key: '0-9', id: 'brk-0', label: '10以下' }
];

// 從學校成績單文字一鍵自動解析 11 格官方級距與單科平均（絕不留存任何個別學生姓名與分數）
function parseSchoolReportText() {
    const raw = (document.getElementById('cfg-stats-paste')?.value || '').trim();
    if (!raw) {
        alert('請先將學校段考成績單（含成績分佈與單科平均）複製貼上至上方文字框！');
        return;
    }

    // 偵測班級（如 701~710）
    const clsMatch = raw.match(/\b(70[1-9]|710)\b/);
    if (clsMatch) {
        const clsSel = document.getElementById('cfg-stats-class');
        if (clsSel) clsSel.value = clsMatch[1];
    }

    // 擷取單科平均
    const avgMatch = raw.match(/單科平均[^\d]*([\d]+(?:\.[\d]+)?)/);
    if (avgMatch) {
        const avgEl = document.getElementById('cfg-stats-avg');
        if (avgEl) avgEl.value = avgMatch[1];
    }

    // 擷取 11 格官方成績分佈（先避開「成績累積人數」區段）
    const distPart = raw.split('成績累積人數')[0] || raw;
    const patterns = [
        { id: 'brk-100', re: /100\s*分(?!\s*以上)\s+(\d+)/ },
        { id: 'brk-90',  re: /90\s*-\s*99\s+(\d+)/ },
        { id: 'brk-80',  re: /80\s*-\s*89\s+(\d+)/ },
        { id: 'brk-70',  re: /70\s*-\s*79\s+(\d+)/ },
        { id: 'brk-60',  re: /60\s*-\s*69\s+(\d+)/ },
        { id: 'brk-50',  re: /50\s*-\s*59\s+(\d+)/ },
        { id: 'brk-40',  re: /40\s*-\s*49\s+(\d+)/ },
        { id: 'brk-30',  re: /30\s*-\s*39\s+(\d+)/ },
        { id: 'brk-20',  re: /20\s*-\s*29\s+(\d+)/ },
        { id: 'brk-10',  re: /10\s*-\s*19\s+(\d+)/ },
        { id: 'brk-0',   re: /10\s*以下\s+(\d+)/ }
    ];

    let matchedCount = 0;
    patterns.forEach(p => {
        const m = distPart.match(p.re);
        if (m) {
            const el = document.getElementById(p.id);
            if (el) el.value = parseInt(m[1], 10);
            matchedCount++;
        }
    });

    updateBracketSumUI();
    const statusEl = document.getElementById('cfg-stats-status');
    const clsName = document.getElementById('cfg-stats-class')?.value || '';
    const avgVal = document.getElementById('cfg-stats-avg')?.value || '未偵測';
    const sumVal = document.getElementById('cfg-bracket-total')?.textContent || '0';
    if (statusEl) {
        statusEl.textContent = `✨ 已自動辨識 ${clsName} 班（均分 ${avgVal}、共 ${sumVal} 人），請核對後按「儲存並發佈」！`;
    }
    // 立即清空貼上框，不留學生個資在網頁上
    const pasteEl = document.getElementById('cfg-stats-paste');
    if (pasteEl) pasteEl.value = '';
    if (matchedCount === 0 && !avgMatch) {
        alert('⚠️ 未偵測到標準格式，請確認有包含「成績分佈」與「單科平均」區塊，或直接手動輸入下方數字。');
    }
}

let prefetchedClassStatsCache = {}; // { "11501_2_701": { classAvg, brackets, hasData } }

function getStatsLocalKey(examId, cls) {
    return `gas_class_stats_${examId}_${cls}`;
}

function updateBracketSumUI() {
    let sum = 0;
    BRACKET_FIELDS.forEach(f => {
        const el = document.getElementById(f.id);
        const val = parseInt(el ? el.value : '', 10);
        if (!isNaN(val) && val > 0) sum += val;
    });
    const totalEl = document.getElementById('cfg-bracket-total');
    if (totalEl) totalEl.textContent = sum;
}

function fillTeacherClassStatsForm(stats) {
    const avgEl = document.getElementById('cfg-stats-avg');
    if (avgEl) avgEl.value = (stats && stats.classAvg !== undefined && stats.classAvg !== null) ? stats.classAvg : '';
    const brk = (stats && stats.brackets) ? stats.brackets : {};
    BRACKET_FIELDS.forEach(f => {
        const el = document.getElementById(f.id);
        if (el) {
            const v = brk[f.key];
            el.value = (v !== undefined && v !== null && v !== '') ? v : '';
        }
    });
    updateBracketSumUI();
}

function loadClassStatsForTeacher() {
    const examId = document.getElementById('cfg-dispatch-exam')?.value || currentStudent.examId || '11501_2';
    const cls = document.getElementById('cfg-stats-class')?.value || '701';
    const statusEl = document.getElementById('cfg-stats-status');

    // 先讀取本機暫存立即顯示
    const localRaw = localStorage.getItem(getStatsLocalKey(examId, cls));
    if (localRaw) {
        try {
            fillTeacherClassStatsForm(JSON.parse(localRaw));
        } catch (e) {
            fillTeacherClassStatsForm(null);
        }
    } else {
        fillTeacherClassStatsForm(null);
    }

    if (!gasAppUrl) {
        if (statusEl) statusEl.textContent = `目前為本機模式（${cls} 班）`;
        return;
    }

    if (statusEl) statusEl.textContent = `⏳ 載入 ${cls} 班雲端組距中...`;
    const url = `${gasAppUrl}?action=getClassStats&examId=${encodeURIComponent(examId)}&class=${encodeURIComponent(cls)}`;
    fetch(url)
        .then(res => res.json())
        .then(data => {
            if (data && data.status === 'success' && data.classStats) {
                const stats = data.classStats;
                if (stats.hasData) {
                    fillTeacherClassStatsForm(stats);
                    localStorage.setItem(getStatsLocalKey(examId, cls), JSON.stringify(stats));
                    prefetchedClassStatsCache[`${examId}_${cls}`] = stats;
                    if (statusEl) statusEl.textContent = `☁️ 已載入 ${cls} 班雲端公告資料`;
                } else {
                    if (statusEl) statusEl.textContent = `${cls} 班尚未發佈組距，請輸入後按發佈`;
                }
            }
        })
        .catch(() => {
            if (statusEl) statusEl.textContent = `⚠️ 雲端讀取失敗，目前顯示本機暫存`;
        });
}

function saveClassStatsToGAS() {
    const examId = document.getElementById('cfg-dispatch-exam')?.value || currentStudent.examId || '11501_2';
    const cls = document.getElementById('cfg-stats-class')?.value || '701';
    const avgVal = (document.getElementById('cfg-stats-avg')?.value || '').trim();
    const brackets = {};
    let hasAnyBracket = false;

    BRACKET_FIELDS.forEach(f => {
        const raw = (document.getElementById(f.id)?.value || '').trim();
        if (raw !== '') {
            const num = Math.max(0, parseInt(raw, 10) || 0);
            brackets[f.key] = num;
            hasAnyBracket = true;
        } else {
            brackets[f.key] = 0;
        }
    });

    if (!avgVal && !hasAnyBracket) {
        alert('⚠️ 請至少輸入「本班平均分數」或任一項「組距人數」再發佈！');
        return;
    }

    const statsObj = { classAvg: avgVal, brackets: brackets, hasData: true };
    localStorage.setItem(getStatsLocalKey(examId, cls), JSON.stringify(statsObj));
    prefetchedClassStatsCache[`${examId}_${cls}`] = statsObj;

    const btn = document.getElementById('btn-save-class-stats');
    const statusEl = document.getElementById('cfg-stats-status');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 正在發佈至雲端試算表...';
    }

    const doneUI = (ok) => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '☁️ 儲存並發佈本班組距與平均給學生查看';
        }
        if (statusEl) {
            statusEl.textContent = ok ? `✅ 已雲端發佈 ${cls} 班組距與平均！` : `⚠️ 網路異常，已先儲存於本機`;
        }
    };

    if (!gasAppUrl) {
        doneUI(true);
        alert(`✅ 已於本機儲存 ${cls} 班組距與平均（班平均：${avgVal || '未填'} 分）！`);
        return;
    }

    fetch(gasAppUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'saveClassStats',
            examId: examId,
            className: cls,
            classAvg: avgVal,
            brackets: brackets
        })
    }).then(() => {
        doneUI(true);
        alert(`☁️ 已成功發佈 ${cls} 班（${examId}）的段考組距與班平均！\n\n• 班級平均：${avgVal || '未填'} 分\n• 組距人數合計：${document.getElementById('cfg-bracket-total')?.textContent || 0} 人\n\n該班學生完成訂正後，平板結算單將自動顯示讓學生抄寫在紙本考卷上！`);
    }).catch(err => {
        console.error('組距雲端發佈失敗:', err);
        doneUI(false);
        alert('⚠️ 雲端發佈暫時失敗，已先保存在本機，請稍後再試一次。');
    });
}

function prefetchStudentClassStats(examId, cls) {
    if (!gasAppUrl) return;
    const key = `${examId}_${cls}`;
    const url = `${gasAppUrl}?action=getClassStats&examId=${encodeURIComponent(examId)}&class=${encodeURIComponent(cls)}`;
    fetch(url)
        .then(res => res.json())
        .then(data => {
            if (data && data.status === 'success' && data.classStats && data.classStats.hasData) {
                prefetchedClassStatsCache[key] = data.classStats;
                localStorage.setItem(getStatsLocalKey(examId, cls), JSON.stringify(data.classStats));
            }
        })
        .catch(() => {});
}

function renderStudentSummaryClassStats(examId, cls) {
    const classLabelEl = document.getElementById('summary-stats-class-label');
    const avgBadgeEl = document.getElementById('summary-stats-avg-badge');
    const tableWrapEl = document.getElementById('summary-stats-table-wrap');
    if (!tableWrapEl) return;

    if (classLabelEl) classLabelEl.textContent = `${cls} 班`;

    const drawStats = (stats) => {
        if (!stats || !stats.hasData) {
            if (avgBadgeEl) avgBadgeEl.textContent = '班平均：尚未公告';
            tableWrapEl.innerHTML = '<div class="student-stats-empty">📌 老師尚未線上公佈本班組距與平均，請依教室黑板公告抄寫至紙本考卷。</div>';
            return;
        }
        if (avgBadgeEl) {
            avgBadgeEl.textContent = stats.classAvg ? `班級平均：${stats.classAvg} 分` : '班級平均：依黑板公告';
        }
        const brk = stats.brackets || {};
        const headerCells = BRACKET_FIELDS.map(f => `<th>${f.label}</th>`).join('');
        const bodyCells = BRACKET_FIELDS.map(f => {
            const val = brk[f.key] !== undefined && brk[f.key] !== '' ? brk[f.key] : 0;
            return `<td>${val}人</td>`;
        }).join('');
        tableWrapEl.innerHTML = `
            <div class="student-stats-table-scroll">
                <table class="student-stats-table">
                    <thead><tr>${headerCells}</tr></thead>
                    <tbody><tr>${bodyCells}</tr></tbody>
                </table>
            </div>
        `;
    };

    const cacheKey = `${examId}_${cls}`;
    if (prefetchedClassStatsCache[cacheKey] && prefetchedClassStatsCache[cacheKey].hasData) {
        drawStats(prefetchedClassStatsCache[cacheKey]);
    } else {
        const localRaw = localStorage.getItem(getStatsLocalKey(examId, cls));
        if (localRaw) {
            try { drawStats(JSON.parse(localRaw)); } catch (e) {}
        }
    }

    if (gasAppUrl) {
        const url = `${gasAppUrl}?action=getClassStats&examId=${encodeURIComponent(examId)}&class=${encodeURIComponent(cls)}`;
        fetch(url)
            .then(res => res.json())
            .then(data => {
                if (data && data.status === 'success') {
                    if (data.classStats && data.classStats.hasData) {
                        prefetchedClassStatsCache[cacheKey] = data.classStats;
                        localStorage.setItem(getStatsLocalKey(examId, cls), JSON.stringify(data.classStats));
                    }
                    drawStats(data.classStats);
                }
            })
            .catch(() => {
                if (!prefetchedClassStatsCache[cacheKey]) drawStats(null);
            });
    } else if (!prefetchedClassStatsCache[cacheKey]) {
        drawStats(null);
    }
}

// 訂正過程中隨時開啟「本班 11 格組距與班平均」彈窗（防下課打鐘前還沒抄到組距）
function openQuickStatsModal() {
    const examId = currentStudent.examId || '11501_2';
    const cls = currentStudent.className || document.getElementById('select-class')?.value || '701';
    const classLabelEl = document.getElementById('quick-stats-class-label');
    const avgBadgeEl = document.getElementById('quick-stats-avg-badge');
    const tableWrapEl = document.getElementById('quick-stats-table-wrap');
    if (classLabelEl) classLabelEl.textContent = `${cls} 班`;

    const drawQuick = (stats) => {
        if (!tableWrapEl) return;
        if (!stats || !stats.hasData) {
            if (avgBadgeEl) avgBadgeEl.textContent = '班平均：尚未公告';
            tableWrapEl.innerHTML = '<div class="student-stats-empty">📌 老師尚未線上公佈本班組距與平均，請依教室黑板公告抄寫至紙本考卷。</div>';
            return;
        }
        if (avgBadgeEl) avgBadgeEl.textContent = stats.classAvg ? `班級平均：${stats.classAvg} 分` : '班級平均：依黑板公告';
        const brk = stats.brackets || {};
        const headerCells = BRACKET_FIELDS.map(f => `<th>${f.label}</th>`).join('');
        const bodyCells = BRACKET_FIELDS.map(f => `<td>${brk[f.key] !== undefined && brk[f.key] !== '' ? brk[f.key] : 0}人</td>`).join('');
        tableWrapEl.innerHTML = `
            <div class="student-stats-table-scroll">
                <table class="student-stats-table">
                    <thead><tr>${headerCells}</tr></thead>
                    <tbody><tr>${bodyCells}</tr></tbody>
                </table>
            </div>
        `;
    };

    const cacheKey = `${examId}_${cls}`;
    if (prefetchedClassStatsCache[cacheKey] && prefetchedClassStatsCache[cacheKey].hasData) {
        drawQuick(prefetchedClassStatsCache[cacheKey]);
    } else if (gasAppUrl) {
        const url = `${gasAppUrl}?action=getClassStats&examId=${encodeURIComponent(examId)}&class=${encodeURIComponent(cls)}`;
        fetch(url)
            .then(res => res.json())
            .then(data => {
                if (data && data.status === 'success') {
                    if (data.classStats && data.classStats.hasData) {
                        prefetchedClassStatsCache[cacheKey] = data.classStats;
                    }
                    drawQuick(data.classStats);
                }
            })
            .catch(() => drawQuick(null));
    } else {
        drawQuick(null);
    }

    document.getElementById('modal-quick-stats')?.classList.remove('hidden');
}

function closeQuickStatsModal() {
    document.getElementById('modal-quick-stats')?.classList.add('hidden');
}

// 教師後台：從學校成績單一鍵匯入私人隱藏核對庫（_成績核對庫，僅存老師私人試算表，絕不公開）
function importVerifyRosterFromPaste() {
    const raw = (document.getElementById('cfg-stats-paste')?.value || '').trim();
    if (!raw) {
        alert('請先將學校段考成績單（含座號、姓名、分數）複製貼上至上方文字框！');
        return;
    }

    const clsMatch = raw.match(/\b(70[1-9]|710)\b/);
    if (clsMatch) {
        const clsSel = document.getElementById('cfg-stats-class');
        if (clsSel) clsSel.value = clsMatch[1];
    }

    const examId = document.getElementById('cfg-dispatch-exam')?.value || currentStudent.examId || '11501_2';
    const cls = document.getElementById('cfg-stats-class')?.value || '701';

    const roster = [];
    raw.split(/\r?\n/).forEach(line => {
        const m = line.match(/^\s*0?(\d{1,2})\t+([^\t\r\n]+)\t*([\d.]*)/);
        if (m) {
            const seatNum = parseInt(m[1], 10);
            const name = m[2].trim();
            const scoreStr = m[3].trim();
            if (seatNum >= 1 && seatNum <= 50 && name && !/學生|科目|編號/.test(name)) {
                roster.push({
                    seat: String(seatNum).padStart(2, '0'),
                    name: name,
                    score: scoreStr === '' ? '' : parseFloat(scoreStr)
                });
            }
        }
    });

    if (roster.length === 0) {
        alert('⚠️ 未偵測到「座號 / 姓名 / 分數」名單列，請確認是從學校 Excel 成績單完整複製貼上！');
        return;
    }

    if (!gasAppUrl) {
        alert('⚠️ 尚未設定 GAS 網址，無法匯入雲端隱藏核對庫。');
        return;
    }

    const btn = document.getElementById('btn-import-verify-roster');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ 匯入中...';
    }

    fetch(gasAppUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            action: 'saveVerifyRoster',
            examId: examId,
            className: cls,
            roster: roster
        })
    }).then(() => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '🔐 匯入隱藏成績核對庫';
        }
        const pasteEl = document.getElementById('cfg-stats-paste');
        if (pasteEl) pasteEl.value = '';
        const statusEl = document.getElementById('cfg-stats-status');
        if (statusEl) statusEl.textContent = `🔐 已將 ${cls} 班（${roster.length} 位）存入私人隱藏核對庫（絕不對外顯示）！`;
        alert(`🔐 已成功將 ${cls} 班共 ${roster.length} 筆紀錄存入您私人試算表的隱藏分頁「_成績核對庫」！\n\n• 網頁與 GitHub 完全不留存學生個資\n• 學生輸錯分數或姓名時將立即給予正向溫馨提醒重輸，絕不公佈真實分數！`);
    }).catch(() => {
        if (btn) {
            btn.disabled = false;
            btn.textContent = '🔐 匯入隱藏成績核對庫';
        }
        alert('⚠️ 網路暫時異常，請稍後再試一次。');
    });
}
