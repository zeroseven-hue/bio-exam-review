/**
 * ==========================================================================
 * 🧬 國中生物段考錯題診斷與訂正系統 - Google Apps Script (Code.gs 旗艦雲端同步版)
 * 傳承與整合「楊光國中生物互動專案」標準試算表風格：
 *
 * 🌟 核心特色：
 * 1. 自訂選單：【🧬 段考訂正工具】➜【✨ 一鍵美化所有工作表 (高雅科技藍調)】
 * 2. 智慧排版美化：首列凍結、38px 表頭、斑馬紋交替色、欄寬與字型最佳化
 * 3. In-Place Update (就地更新)：同座號覆蓋更新，保留既有第9欄查核狀態，絕不洗板
 * 4. 座號 01~35 嚴格補零純文字格式 (@)，自動排序與學校點名冊 100% 吻合
 * 5. 跨電腦雲端同步：支援「第9欄 教師紙本查核 (👁️ 已查核)」與「_班級設定（請假座號／查核紀錄）」
 * 6. 儀表板即時 API：回傳該班每位學生真實錯題、抄寫主句、查核狀態、請假座號與 Top 5 易錯題
 * 7. LockService 腳本鎖保護：全班 35 人同秒交卷排隊寫入，絕不遺漏衝撞
 * ==========================================================================
 */

var META_SHEET_NAME = "_班級設定";
var VERIFY_SHEET_NAME = "_成績核對庫";
var HEADERS = [
  "提交時間",
  "座號",
  "姓名",
  "段考成績",
  "錯題數",
  "錯題題號",
  "抄寫核心主句紀錄",
  "訂正狀態",
  "教師紙本查核"
];

// 自訂試算表上方選單
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🧬 段考訂正工具')
    .addItem('✨ 一鍵美化所有工作表 (套用高雅科技藍調)', 'formatAllSheets')
    .addItem('🔄 重新依座號排序當前工作表', 'sortActiveSheetBySeat')
    .addToUi();
}

/**
 * 接收前端寫入請求：
 * - startCorrection：學生核對資料進入訂正時回報（讓儀表板即時亮起「🔴 訂正中」紅燈）
 * - submitRecord：學生完成訂正提交紀錄（轉為「🟢 已完成訂正」綠燈）
 * - syncInspected：教師一鍵同步紙本查核打勾 (👁️) 與今日請假座號至雲端
 * - saveClassStats：教師發佈各班段考「組距」與「班級平均」供學生端顯示並抄寫於紙本考卷
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    // 排隊等待最多 30 秒，防止全班同時交卷衝撞
    lock.waitLock(30000);

    var contents = JSON.parse(e.postData.contents);
    var action = contents.action;

    // ----------------------------------------------------------
    // A0. 學生開始訂正（即時亮起「訂正中」紅燈，不覆蓋已完成狀態）
    // ----------------------------------------------------------
    if (action === "startCorrection") {
      var startExamId = String(contents.examId || "11501_2").trim();
      var startClass = String(contents.className || "701").trim();
      var startSheetName = startExamId + "_" + startClass + "班";
      var startSheet = getOrCreateExamSheet(startSheetName);

      var startSeat = normalizeSeat(contents.seat);
      var startName = contents.name || "";
      var startScore = contents.score !== undefined ? contents.score : 0;
      var startWrongCount = contents.wrongCount !== undefined ? contents.wrongCount : 0;
      var startWrongQ = (contents.wrongQuestions || []).join(", ");

      var sData = startSheet.getDataRange().getValues();
      var sFoundRow = -1;
      var sExistingStatus = "";
      var sExistingInspected = "";
      for (var si = 1; si < sData.length; si++) {
        if (normalizeSeat(sData[si][1]) === startSeat) {
          sFoundRow = si + 1;
          sExistingStatus = String(sData[si][7] || "");
          sExistingInspected = sData[si].length >= 9 ? String(sData[si][8] || "") : "";
          break;
        }
      }

      // 若該生先前已「已完成訂正」，重進不降級覆蓋為訂正中，保留原紀錄
      if (sFoundRow > -1 && sExistingStatus.indexOf("已完成") > -1) {
        return responseJSON({ status: "success", message: "該生已完成訂正，保留原狀態" });
      }

      var startRowData = [
        new Date(),
        "'" + startSeat,
        startName,
        startScore,
        startWrongCount,
        "'" + startWrongQ,
        "（學生正在逐題研讀與紙本訂正中...）",
        "訂正中",
        sExistingInspected
      ];

      if (sFoundRow > -1) {
        startSheet.getRange(sFoundRow, 1, 1, startRowData.length).setValues([startRowData]);
      } else {
        startSheet.appendRow(startRowData);
      }

      if (startSheet.getLastRow() > 2) {
        startSheet.getRange(2, 1, startSheet.getLastRow() - 1, HEADERS.length).sort(2);
      }
      // ⚡ 極速優化：建表時已一次性套用完整排版與 40 列斑馬紋，此處不再重複執行 formatExamSheet()，將鎖定時間從 ~3 秒降至 ~0.2 秒，徹底杜絕全班同時登入塞車漏燈！
      return responseJSON({ status: "success", message: "已標記訂正中" });
    }

    // ----------------------------------------------------------
    // A. 學生送出錯題訂正紀錄
    // ----------------------------------------------------------
    if (action === "submitRecord") {
      var examId = String(contents.examId || "11501_2").trim();
      var className = String(contents.className || "701").trim();
      var sheetName = examId + "_" + className + "班";
      var sheet = getOrCreateExamSheet(sheetName);

      var seat = normalizeSeat(contents.seat);
      var name = contents.name || "";
      var score = contents.score !== undefined ? contents.score : 0;
      var wrongCount = contents.wrongCount !== undefined ? contents.wrongCount : 0;
      var wrongQuestions = (contents.wrongQuestions || []).join(", ");
      var cores = "";
      if (wrongCount === 0) {
        cores = "🎉 本次單元滿分全對，無錯題";
      } else if (Array.isArray(contents.correctedCores) && contents.correctedCores.length > 0) {
        cores = contents.correctedCores.map(function(c) {
          return "[第" + c.id + "題] " + (c.core || "已完成紙本抄寫訂正");
        }).join("；\n");
      } else {
        cores = "已完成紙本抄寫訂正（共 " + wrongCount + " 題）";
      }

      // 檢查是否已有該座號資料（就地更新防洗板，並保留原本第 9 欄查核狀態）
      var data = sheet.getDataRange().getValues();
      var foundRow = -1;
      var existingInspected = "";
      for (var i = 1; i < data.length; i++) {
        if (normalizeSeat(data[i][1]) === seat) {
          foundRow = i + 1;
          existingInspected = data[i].length >= 9 ? String(data[i][8] || "") : "";
          break;
        }
      }

      // 若老師先前已先預勾查核，亦自動保留
      if (!existingInspected) {
        var meta = getClassMeta(examId, className);
        if (meta.inspectedSeats.indexOf(seat) > -1) {
          existingInspected = "👁️ 已查核";
        }
      }

      var rowData = [
        new Date(),            // 1. 提交時間
        "'" + seat,            // 2. 座號 (單引號強制純文字補零 01~35)
        name,                  // 3. 姓名
        score,                 // 4. 段考原始成績
        wrongCount,            // 5. 錯題數
        "'" + wrongQuestions,  // 6. 錯題題號 (單引號強制純文字，防試算表把 "1, 2" 誤轉成 1月2日)
        cores,                 // 7. 抄寫核心主句紀錄
        "已完成訂正",           // 8. 訂正狀態
        existingInspected      // 9. 教師紙本查核
      ];

      if (foundRow > -1) {
        sheet.getRange(foundRow, 1, 1, rowData.length).setValues([rowData]);
      } else {
        sheet.appendRow(rowData);
      }

      // 自動依座號排序 (第 2 欄)
      if (sheet.getLastRow() > 2) {
        sheet.getRange(2, 1, sheet.getLastRow() - 1, HEADERS.length).sort(2);
      }
      // ⚡ 極速優化：建表時已完成美化，下課前全班同時交卷不再重複重繪 50+ 格樣式，避免 30 秒鎖逾時！
      return responseJSON({ status: "success", message: "紀錄已登錄" });
    }

    // ----------------------------------------------------------
    // B. 教師同步紙本查核狀態與請假座號（跨電腦雲端同步）
    // ----------------------------------------------------------
    if (action === "syncInspected") {
      var syncExamId = String(contents.examId || "11501_2").trim();
      var syncClass = String(contents.className || "701").trim();
      var inspectedList = normalizeSeatArray(contents.inspectedSeats || []);
      var absentList = normalizeSeatArray(contents.absentSeats || []);

      // 1. 寫入 _班級設定（讓尚未線上交卷的座號與請假名單也能跨電腦同步）
      saveClassMeta(syncExamId, syncClass, absentList, inspectedList);

      // 2. 同步更新該班工作表的第 9 欄「教師紙本查核」
      var targetSheetName = syncExamId + "_" + syncClass + "班";
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var targetSheet = ss.getSheetByName(targetSheetName);
      if (targetSheet) {
        ensureExamHeaders(targetSheet);
        var lastRow = targetSheet.getLastRow();
        if (lastRow > 1) {
          var seatValues = targetSheet.getRange(2, 2, lastRow - 1, 1).getValues();
          var inspectColValues = [];
          for (var r = 0; r < seatValues.length; r++) {
            var sVal = normalizeSeat(seatValues[r][0]);
            var isChecked = inspectedList.indexOf(sVal) > -1;
            inspectColValues.push([isChecked ? "👁️ 已查核" : ""]);
          }
          targetSheet.getRange(2, 9, lastRow - 1, 1).setValues(inspectColValues);
        }
      }

      return responseJSON({
        status: "success",
        message: "已同步教師查核與請假紀錄至雲端",
        inspectedCount: inspectedList.length,
        absentCount: absentList.length
      });
    }

    // ----------------------------------------------------------
    // C. 教師發佈各班段考組距與班級平均（雲端同步給學生平板顯示）
    // ----------------------------------------------------------
    if (action === "saveClassStats") {
      var statsExamId = String(contents.examId || "11501_2").trim();
      var statsClass = String(contents.className || "701").trim();
      var classAvg = contents.classAvg !== undefined && contents.classAvg !== null ? String(contents.classAvg).trim() : "";
      var bracketsObj = contents.brackets || {};

      saveClassStatsMeta(statsExamId, statsClass, classAvg, bracketsObj);

      return responseJSON({
        status: "success",
        message: "已發佈 " + statsClass + " 班之組距與班平均至雲端"
      });
    }

    // ----------------------------------------------------------
    // D. 教師匯入各班私人成績核對庫（自動隱藏分頁 _成績核對庫，絕不對外顯示分數）
    // ----------------------------------------------------------
    if (action === "saveVerifyRoster") {
      var vExamId = String(contents.examId || "11501_2").trim();
      var vClass = String(contents.className || "701").trim();
      var roster = Array.isArray(contents.roster) ? contents.roster : [];
      var savedCount = saveVerifyRosterData(vExamId, vClass, roster);
      return responseJSON({
        status: "success",
        message: "已更新 " + vClass + " 班隱藏核對庫（共 " + savedCount + " 筆）",
        count: savedCount
      });
    }

    return responseJSON({ status: "error", message: "未知的 action: " + action });
  } catch (err) {
    return responseJSON({ status: "error", message: err.toString() });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 儀表板與學生端查詢 API：
 * - action=getClassStats：僅回傳該班「教師公告之組距與班級平均」（供學生端安全讀取，絕不回傳任何個別學生資料）
 * - action=getDashboard（預設）：回傳班平均、完成人數、學生明細、查核名單、請假名單、Top 5 易錯題與公告組距
 */
function doGet(e) {
  try {
    var params = e ? e.parameter : {};
    var action = String(params.action || "getDashboard").trim();
    var examId = String(params.examId || "11501_2").trim();
    var className = String(params.class || "701").trim();

    var meta = getClassMeta(examId, className);

    // 學生端專用安全端點 1：只回傳統計組距與班平均，零個資外洩風險
    if (action === "getClassStats") {
      return responseJSON({
        status: "success",
        examId: examId,
        className: className,
        classStats: meta.classStats
      });
    }

    // 學生端專用安全端點 2：零洩漏雲端盲驗（只回傳 ok: true/false，永遠不吐出任何真實分數或姓名！）
    if (action === "verifyScore") {
      var vSeat = normalizeSeat(params.seat);
      var vName = String(params.name || "").replace(/\s+/g, "").trim();
      var vScore = parseFloat(params.score);
      var checkResult = verifyStudentScoreBlind(examId, className, vSeat, vName, vScore);
      return responseJSON(checkResult);
    }

    var sheetName = examId + "_" + className + "班";
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(sheetName);

    if (!sheet || sheet.getLastRow() <= 1) {
      return responseJSON({
        status: "success",
        examId: examId,
        className: className,
        completedCount: 0,
        correctingCount: 0,
        avgScore: 0,
        records: [],
        topErrors: [],
        inspectedSeats: meta.inspectedSeats,
        absentSeats: meta.absentSeats,
        classStats: meta.classStats
      });
    }

    ensureExamHeaders(sheet);
    var data = sheet.getDataRange().getValues();
    var rows = data.slice(1);
    var totalScore = 0;
    var scoredCount = 0;
    var completedCount = 0;
    var correctingCount = 0;
    var records = [];
    var questionErrorMap = {};
    var inspectedSet = {};

    // 先納入 _班級設定 中的已查核座號
    meta.inspectedSeats.forEach(function(s) { inspectedSet[s] = true; });

    rows.forEach(function(r) {
      if (!r[1] && !r[2]) return; // 略過空白列
      var seat = normalizeSeat(r[1]);
      var score = parseFloat(r[3]);
      if (!isNaN(score)) {
        totalScore += score;
        scoredCount++;
      } else {
        score = 0;
      }

      var rawWrongCell = r[5];
      var wListNums = [];
      if (!(rawWrongCell instanceof Date)) {
        wListNums = String(rawWrongCell || "")
          .replace(/^'/, "")
          .split(",")
          .map(function(s) { return parseInt(s.trim(), 10); })
          .filter(function(n) { return !isNaN(n) && n > 0; });
      }
      // 救援機制：若舊資料曾被試算表轉成日期導致空陣列，自動從第 7 欄 [第N題] 還原題號
      if (wListNums.length === 0 && r[6]) {
        var matches = String(r[6]).match(/\[第(\d+)題\]/g) || [];
        matches.forEach(function(m) {
          var num = parseInt(m.replace(/\D/g, ""), 10);
          if (!isNaN(num) && wListNums.indexOf(num) === -1) wListNums.push(num);
        });
      }

      wListNums.forEach(function(qNum) {
        var key = String(qNum);
        questionErrorMap[key] = (questionErrorMap[key] || 0) + 1;
      });

      var statusText = String(r[7] || "已完成訂正");
      var isDone = statusText.indexOf("已完成") > -1;
      if (isDone) completedCount++;
      else correctingCount++;

      var col9 = r.length >= 9 ? String(r[8] || "") : "";
      var isInspected = col9.indexOf("已查核") > -1 || !!inspectedSet[seat];
      if (isInspected) inspectedSet[seat] = true;

      records.push({
        seat: seat,
        name: String(r[2] || ""),
        score: score,
        wrongCount: parseInt(r[4], 10) || wListNums.length,
        wrongQuestions: wListNums,
        cores: String(r[6] || ""),
        status: statusText,
        inspected: isInspected,
        done: isDone
      });
    });

    var avgScore = scoredCount > 0 ? Math.round((totalScore / scoredCount) * 10) / 10 : 0;

    var topErrors = Object.keys(questionErrorMap)
      .map(function(k) { return { id: parseInt(k, 10), count: questionErrorMap[k] }; })
      .filter(function(item) { return !isNaN(item.id); })
      .sort(function(a, b) { return b.count - a.count; })
      .slice(0, 5);

    var mergedInspected = Object.keys(inspectedSet).sort();

    return responseJSON({
      status: "success",
      examId: examId,
      className: className,
      completedCount: completedCount,
      correctingCount: correctingCount,
      avgScore: avgScore,
      records: records,
      topErrors: topErrors,
      inspectedSeats: mergedInspected,
      absentSeats: meta.absentSeats,
      classStats: meta.classStats
    });
  } catch (err) {
    return responseJSON({ status: "error", message: err.toString() });
  }
}

/**
 * 取得或建立班級段考分頁
 */
function getOrCreateExamSheet(sheetName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
    sheet.appendRow(HEADERS);
    formatExamSheet(sheet);
  } else {
    ensureExamHeaders(sheet);
  }
  return sheet;
}

/**
 * 相容舊 8 欄工作表：自動補上第 9 欄「教師紙本查核」表頭
 */
function ensureExamHeaders(sheet) {
  if (!sheet) return;
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    return;
  }
  var col9Header = String(sheet.getRange(1, 9).getValue() || "").trim();
  if (!col9Header) {
    sheet.getRange(1, 9).setValue(HEADERS[8]);
  }
}

/**
 * 取得或建立 _班級設定 工作表（存放各考次各班之請假座號、教師查核、公告班平均與組距）
 */
function getOrCreateMetaSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(META_SHEET_NAME);
  var metaHeaders = ["考次_班級鍵值", "請假座號", "教師已查核座號", "最後更新時間", "教師公告班平均", "教師公告組距JSON"];
  if (!sheet) {
    sheet = ss.insertSheet(META_SHEET_NAME);
    sheet.appendRow(metaHeaders);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 6)
      .setBackground("#334155")
      .setFontColor("#FFFFFF")
      .setFontWeight("bold");
  } else {
    // 相容既有 4 欄工作表：自動補齊第 5、6 欄表頭
    if (!String(sheet.getRange(1, 5).getValue() || "").trim()) {
      sheet.getRange(1, 5).setValue(metaHeaders[4]).setBackground("#334155").setFontColor("#FFFFFF").setFontWeight("bold");
    }
    if (!String(sheet.getRange(1, 6).getValue() || "").trim()) {
      sheet.getRange(1, 6).setValue(metaHeaders[5]).setBackground("#334155").setFontColor("#FFFFFF").setFontWeight("bold");
    }
  }
  return sheet;
}

function getClassMeta(examId, className) {
  var defaultStats = { classAvg: "", brackets: {}, hasData: false };
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(META_SHEET_NAME);
  if (!sheet || sheet.getLastRow() <= 1) {
    return { absentSeats: [], inspectedSeats: [], classStats: defaultStats };
  }
  var key = examId + "_" + className;
  var data = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === key) {
      var rawAvg = data[i].length >= 5 ? String(data[i][4] !== undefined && data[i][4] !== null ? data[i][4] : "").replace(/^'/, "").trim() : "";
      var rawBrackets = data[i].length >= 6 ? String(data[i][5] || "").replace(/^'/, "").trim() : "";
      var parsedBrackets = {};
      if (rawBrackets) {
        try { parsedBrackets = JSON.parse(rawBrackets); } catch (e) {}
      }
      var hasBracketVal = Object.keys(parsedBrackets).some(function(k) {
        return parsedBrackets[k] !== "" && parsedBrackets[k] !== null && parsedBrackets[k] !== undefined;
      });
      return {
        absentSeats: parseSeatCsv(data[i][1]),
        inspectedSeats: parseSeatCsv(data[i][2]),
        classStats: {
          classAvg: rawAvg,
          brackets: parsedBrackets,
          hasData: !!(rawAvg || hasBracketVal)
        }
      };
    }
  }
  return { absentSeats: [], inspectedSeats: [], classStats: defaultStats };
}

function saveClassMeta(examId, className, absentList, inspectedList) {
  var sheet = getOrCreateMetaSheet();
  var key = examId + "_" + className;
  var data = sheet.getDataRange().getValues();
  var foundRow = -1;
  var existingAvg = "";
  var existingBrackets = "";
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === key) {
      foundRow = i + 1;
      existingAvg = data[i].length >= 5 ? String(data[i][4] !== undefined && data[i][4] !== null ? data[i][4] : "") : "";
      existingBrackets = data[i].length >= 6 ? String(data[i][5] || "") : "";
      break;
    }
  }
  var rowValues = [
    key,
    "'" + absentList.join(", "),
    "'" + inspectedList.join(", "),
    new Date(),
    existingAvg ? "'" + existingAvg.replace(/^'/, "") : "",
    existingBrackets ? "'" + existingBrackets.replace(/^'/, "") : ""
  ];
  if (foundRow > -1) {
    sheet.getRange(foundRow, 1, 1, 6).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }
}

function saveClassStatsMeta(examId, className, classAvg, bracketsObj) {
  var sheet = getOrCreateMetaSheet();
  var key = examId + "_" + className;
  var data = sheet.getDataRange().getValues();
  var foundRow = -1;
  var existingAbsent = "";
  var existingInspected = "";
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][0]).trim() === key) {
      foundRow = i + 1;
      existingAbsent = String(data[i][1] || "");
      existingInspected = String(data[i][2] || "");
      break;
    }
  }
  var jsonStr = JSON.stringify(bracketsObj || {});
  var rowValues = [
    key,
    existingAbsent ? "'" + existingAbsent.replace(/^'/, "") : "",
    existingInspected ? "'" + existingInspected.replace(/^'/, "") : "",
    new Date(),
    classAvg ? "'" + String(classAvg).replace(/^'/, "") : "",
    "'" + jsonStr
  ];
  if (foundRow > -1) {
    sheet.getRange(foundRow, 1, 1, 6).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }
}

function normalizeSeat(raw) {
  var s = String(raw === undefined || raw === null ? "" : raw).replace(/^'/, "").trim();
  var num = parseInt(s, 10);
  if (!isNaN(num) && num > 0) {
    return (num < 10 ? "0" : "") + String(num);
  }
  return s.length === 1 ? "0" + s : (s || "01");
}

function normalizeSeatArray(arr) {
  var map = {};
  (arr || []).forEach(function(item) {
    var trimmed = String(item || "").trim();
    if (trimmed) {
      var norm = normalizeSeat(trimmed);
      map[norm] = true;
    }
  });
  return Object.keys(map).sort();
}

function parseSeatCsv(str) {
  var raw = String(str || "").replace(/^'/, "").trim();
  if (!raw) return [];
  return normalizeSeatArray(raw.split(","));
}

/**
 * ✨ 一鍵美化所有工作表 (高雅科技藍調主題)
 */
function formatAllSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  var count = 0;

  for (var i = 0; i < sheets.length; i++) {
    var sName = sheets[i].getName();
    if (sName === META_SHEET_NAME || sName === VERIFY_SHEET_NAME) continue;
    ensureExamHeaders(sheets[i]);
    formatExamSheet(sheets[i]);
    count++;
  }

  SpreadsheetApp.getActiveSpreadsheet().toast(
    "已成功套用科技藍調美化至 " + count + " 個班級工作表！",
    "✨ 一鍵美化完成",
    4
  );
}

/**
 * 依座號排序當前工作表
 */
function sortActiveSheetBySeat() {
  var sheet = SpreadsheetApp.getActiveSheet();
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).sort(2);
    SpreadsheetApp.getActiveSpreadsheet().toast("已依座號重新排序！", "✅ 排序成功", 3);
  }
}

/**
 * 🌟 核心美化函數：科技藍調風格、斑馬交替紋、精準欄寬（9 欄版）
 */
function formatExamSheet(sheet) {
  if (!sheet || sheet.getName() === META_SHEET_NAME || sheet.getName() === VERIFY_SHEET_NAME) return;

  ensureExamHeaders(sheet);
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var lastCol = HEADERS.length; // 9 欄

  // 1. 凍結首列與表頭高度 (38px)
  sheet.setFrozenRows(1);
  sheet.setRowHeight(1, 38);

  // 2. 表頭文字與顏色 (深海科技藍 #1E3A8A)
  var headerRange = sheet.getRange(1, 1, 1, lastCol);
  headerRange
    .setBackground("#1E3A8A")
    .setFontColor("#FFFFFF")
    .setFontWeight("bold")
    .setFontSize(11)
    .setVerticalAlignment("middle")
    .setHorizontalAlignment("center");

  // 3. 欄位最佳化寬度
  sheet.setColumnWidth(1, 160); // 1. 提交時間
  sheet.setColumnWidth(2, 65);  // 2. 座號
  sheet.setColumnWidth(3, 95);  // 3. 姓名
  sheet.setColumnWidth(4, 90);  // 4. 段考成績
  sheet.setColumnWidth(5, 80);  // 5. 錯題數
  sheet.setColumnWidth(6, 120); // 6. 錯題題號
  sheet.setColumnWidth(7, 340); // 7. 抄寫核心主句紀錄
  sheet.setColumnWidth(8, 100); // 8. 訂正狀態
  sheet.setColumnWidth(9, 115); // 9. 教師紙本查核

  // 4. 資料列排版與垂直置中
  if (lastRow > 1) {
    var dataRange = sheet.getRange(2, 1, lastRow - 1, lastCol);
    dataRange.setVerticalAlignment("middle").setFontSize(10);

    sheet.getRange(2, 1, lastRow - 1, 1).setHorizontalAlignment("center"); // 時間
    sheet.getRange(2, 2, lastRow - 1, 1).setHorizontalAlignment("center").setNumberFormat("@"); // 座號補零純文字
    sheet.getRange(2, 3, lastRow - 1, 1).setHorizontalAlignment("center").setFontWeight("bold"); // 姓名
    sheet.getRange(2, 4, lastRow - 1, 1).setHorizontalAlignment("center").setFontWeight("bold"); // 成績
    sheet.getRange(2, 5, lastRow - 1, 1).setHorizontalAlignment("center"); // 錯題數
    sheet.getRange(2, 6, lastRow - 1, 1).setHorizontalAlignment("center").setNumberFormat("@"); // 錯題題號純文字防轉日期
    sheet.getRange(2, 7, lastRow - 1, 1).setHorizontalAlignment("left").setWrap(true); // 主句自動換行
    sheet.getRange(2, 8, lastRow - 1, 1).setHorizontalAlignment("center").setFontWeight("bold").setFontColor("#059669"); // 狀態綠色
    sheet.getRange(2, 9, lastRow - 1, 1).setHorizontalAlignment("center").setFontWeight("bold").setFontColor("#4F46E5"); // 查核靛藍

    for (var r = 2; r <= Math.min(lastRow, 50); r++) {
      sheet.setRowHeight(r, 36);
    }
  }

  // 5. 套用斑馬條紋交替色彩 (白底 / 冰川淺藍 #F0F9FF)
  try {
    var bandings = sheet.getBandings();
    for (var b = 0; b < bandings.length; b++) {
      bandings[b].remove();
    }
    var fullRange = sheet.getRange(1, 1, Math.max(lastRow, 40), lastCol);
    fullRange.applyRowBanding()
      .setHeaderRowColor("#1E3A8A")
      .setFirstRowColor("#FFFFFF")
      .setSecondRowColor("#F0F9FF");
  } catch (e) {}
}

function responseJSON(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * ==========================================================================
 * 🔐 隱藏分頁 _成績核對庫（僅存在老師私人試算表，自動隱藏工作表、絕不公開任何成績）
 * 欄位：1. 考次_班級_座號 | 2. 考次_班級 | 3. 座號 | 4. 真實姓名 | 5. 紙本成績(空=缺考) | 6. 更新時間
 * ==========================================================================
 */
function getOrCreateVerifySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(VERIFY_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(VERIFY_SHEET_NAME);
    sheet.appendRow(["考次_班級_座號", "考次_班級", "座號", "真實姓名", "正確成績", "最後更新時間"]);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 6)
      .setBackground("#475569")
      .setFontColor("#FFFFFF")
      .setFontWeight("bold");
    try { sheet.hideSheet(); } catch (e) {}
  }
  return sheet;
}

function saveVerifyRosterData(examId, className, roster) {
  var sheet = getOrCreateVerifySheet();
  var classKey = examId + "_" + className;
  var data = sheet.getDataRange().getValues();
  var keepRows = [];
  if (data.length > 0) keepRows.push(data[0]);
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][1]).trim() !== classKey) {
      keepRows.push(data[i]);
    }
  }

  var now = new Date();
  var added = 0;
  roster.forEach(function(item) {
    var seat = normalizeSeat(item.seat);
    var name = String(item.name || "").replace(/\s+/g, "").trim();
    if (!name) return;
    var scoreVal = (item.score === "" || item.score === null || item.score === undefined || isNaN(parseFloat(item.score)))
      ? ""
      : parseFloat(item.score);
    keepRows.push([
      classKey + "_" + seat,
      classKey,
      "'" + seat,
      name,
      scoreVal,
      now
    ]);
    added++;
  });

  sheet.clearContents();
  if (keepRows.length > 0) {
    sheet.getRange(1, 1, keepRows.length, 6).setValues(keepRows);
  }
  try { sheet.hideSheet(); } catch (e) {}
  return added;
}

function verifyStudentScoreBlind(examId, className, seat, name, score) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(VERIFY_SHEET_NAME);
  // 若老師尚未建立核對庫，自動放行不卡課
  if (!sheet || sheet.getLastRow() <= 1) {
    return { status: "success", ok: true, mode: "open" };
  }

  var classKey = examId + "_" + className;
  var targetKey = classKey + "_" + seat;
  var data = sheet.getDataRange().getValues();
  var classHasRoster = false;
  var matchedRow = null;

  for (var i = 1; i < data.length; i++) {
    if (String(data[i][1]).trim() === classKey) {
      classHasRoster = true;
      if (String(data[i][0]).trim() === targetKey) {
        matchedRow = data[i];
        break;
      }
    }
  }

  // 若該班級老師尚未匯入核對庫，自動放行不卡課
  if (!classHasRoster) {
    return { status: "success", ok: true, mode: "open" };
  }

  // 找不到該座號（例如超額座號）
  if (!matchedRow) {
    return { status: "success", ok: false, reason: "mismatch" };
  }

  var expectedName = String(matchedRow[3] || "").replace(/\s+/g, "").trim();
  var rawExpectedScore = matchedRow[4];

  // 缺考或尚無分數紀錄
  if (rawExpectedScore === "" || rawExpectedScore === null || rawExpectedScore === undefined) {
    return { status: "success", ok: false, reason: "absent" };
  }

  var expectedScore = parseFloat(rawExpectedScore);
  var nameMatches = (expectedName === name);
  var scoreMatches = (!isNaN(score) && !isNaN(expectedScore) && Math.abs(expectedScore - score) < 0.01);

  if (nameMatches && scoreMatches) {
    return { status: "success", ok: true, mode: "verified" };
  }
  // 零洩漏原則：無論姓名或分數不符，統一只回傳 mismatch，絕不洩漏哪一項錯或真實分數！
  return { status: "success", ok: false, reason: "mismatch" };
}
