const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

async function downloadPayrollFile(url, fallbackFilename) {
  const response = await fetch(url);
  if (!response.ok) {
    let message = "Unable to download the payroll file.";
    try {
      const error = await response.json();
      if (typeof error.detail === "string") message = error.detail;
    } catch {}
    throw new Error(message);
  }
  const disposition = response.headers.get("Content-Disposition") || "";
  const filenameMatch = disposition.match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i);
  const filename = filenameMatch?.[1]
    ? decodeURIComponent(filenameMatch[1])
    : filenameMatch?.[2] || fallbackFilename;
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
const availableViews = new Set([
  "home",
  "employees",
  "payroll",
  "reports",
  "settings",
]);
let compensationRulesCache = [];
let employeesCache = [];
let periodsCache = [];
let payrollEntriesCache = [];
let earningsCodesCache = [];
let trainerPendingRecords = [];
let trainerImportSummary = null;
let operaTransactionsCache = [];
let operaSelectedIds = new Set();
let operaGroupSalesTransactionIds = [];
let ruleDialogContext = {};
let ruleBatchPreview = null;
let ruleDialogBusy = false;

function showAppView(viewName, updateHash = true) {
  const selectedView = availableViews.has(viewName) ? viewName : "home";

  document.querySelectorAll("[data-app-view]").forEach((section) => {
    section.classList.toggle(
      "view-hidden",
      section.dataset.appView !== selectedView,
    );
  });

  document.querySelectorAll("[data-view-target]").forEach((button) => {
    const isActive = button.dataset.viewTarget === selectedView;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
  });

  if (updateHash) {
    history.replaceState(null, "", `#${selectedView}`);
  }

  window.scrollTo({ top: 0, behavior: "smooth" });
}

document
  .querySelector(".app-navigation")
  .addEventListener("click", (event) => {
    const button = event.target.closest("[data-view-target]");
    if (button) {
      showAppView(button.dataset.viewTarget);
    }
  });

window.addEventListener("hashchange", () => {
  showAppView(window.location.hash.slice(1), false);
});

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function showEmptyRow(table, columns, message) {
  table.innerHTML = `
    <tr>
      <td class="empty" colspan="${columns}">
        ${escapeHtml(message)}
      </td>
    </tr>
  `;
}

async function loadPayPeriodSummary(payPeriodId) {
  if (!payPeriodId) {
    return null;
  }

  const response = await fetch(`/pay-periods/${payPeriodId}/summary`);

  if (!response.ok) {
    throw new Error("Unable to load the pay period summary.");
  }

  return response.json();
}

async function loadPayPeriodWarnings(payPeriodId) {
  if (!payPeriodId) {
    return null;
  }

  const response = await fetch(`/pay-periods/${payPeriodId}/warnings`);

  if (!response.ok) {
    throw new Error("Unable to load pay period warnings.");
  }

  return response.json();
}

async function loadPayrollSettings() {
  const response = await fetch("/settings");

  if (!response.ok) {
    throw new Error("Unable to load settings.");
  }

  const settings = await response.json();
  const form = document.querySelector("#settings-form");
  form.elements.company_code.value = settings.company_code;
  form.elements.batch_id.value = settings.batch_id;
  form.elements.flsa_workweek.value = settings.flsa_workweek;
}

function getPeriodDates(period) {
  const dates = [];
  const current = new Date(`${period.start_date}T12:00:00`);
  const end = new Date(`${period.end_date}T12:00:00`);
  while (current <= end) {
    dates.push(current.toISOString().slice(0, 10));
    current.setDate(current.getDate() + 1);
  }
  return dates;
}

function formatQuickDate(dateValue) {
  return new Intl.DateTimeFormat("es-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${dateValue}T00:00:00Z`));
}

function normalizeReportText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        value += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === "," && !quoted) {
      row.push(value);
      value = "";
    } else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      row.push(value);
      if (row.some((item) => item !== "")) rows.push(row);
      row = [];
      value = "";
    } else {
      value += character;
    }
  }
  if (value || row.length) {
    row.push(value);
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map((header) => header.replace(/^\uFEFF/, "").trim());
  return rows.slice(1).map((values) => Object.fromEntries(
    headers.map((header, index) => [header, values[index] || ""]),
  ));
}

function parseTrainerReportDate(value) {
  const match = String(value).match(
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s+(\d{4})$/i,
  );
  if (!match) return null;
  const months = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const month = months.indexOf(match[1].toLowerCase()) + 1;
  return `${match[3]}-${String(month).padStart(2, "0")}-${String(Number(match[2])).padStart(2, "0")}`;
}

function selectTrainerRule(employee, className, classLength, entryDate) {
  const normalizedClass = normalizeReportText(className);
  const candidates = compensationRulesCache.filter((rule) =>
    rule.employee_id === employee.id &&
    rule.active &&
    rule.pay_method === "per_class" &&
    rule.effective_from <= entryDate &&
    (!rule.effective_to || rule.effective_to >= entryDate)
  );

  const exact = candidates.filter((rule) =>
    [rule.class_type, rule.activity]
      .some((label) => normalizeReportText(label) === normalizedClass)
  );
  if (exact.length === 1) return exact[0];

  const isPrivate = normalizedClass.includes("private");
  const isGroupSales = normalizedClass.includes("group sales");
  if (isPrivate) {
    const privateRules = candidates.filter((rule) => rule.earnings_code === "P05");
    if (privateRules.length === 1) return privateRules[0];
  }
  if (isGroupSales) return null;
  if (employee.pay_type === "salary") return null;

  const descriptive = candidates.filter((rule) =>
    [rule.class_type, rule.activity].some((label) => {
      const normalizedLabel = normalizeReportText(label);
      return normalizedLabel && (
        normalizedClass.includes(normalizedLabel) ||
        normalizedLabel.includes(normalizedClass)
      );
    })
  );
  if (descriptive.length === 1) return descriptive[0];

  const duration = Number(classLength);
  const durationMatches = candidates.filter(
    (rule) => rule.duration_minutes && rule.duration_minutes === duration,
  );
  if (durationMatches.length === 1) return durationMatches[0];

  const regularRules = candidates.filter((rule) => rule.earnings_code === "P04");
  return regularRules.length === 1 ? regularRules[0] : null;
}

function showTrainerReportResult(summary, pendingRecords = []) {
  const selections = new Map([...document.querySelectorAll("[data-pending-id]")].map((row) => [Number(row.dataset.pendingId), {
    rule: row.querySelector(".pending-rule-select")?.value,
    checked: row.querySelector(".trainer-pending-checkbox")?.checked,
  }]));
  const result = document.querySelector("#trainer-report-result");
  result.classList.remove("field-hidden");
  result.innerHTML = `
    <strong>${summary}</strong>
    ${pendingRecords.length ? `
      <div class="pending-toolbar">
        <label><input type="checkbox" id="select-all-trainer-pending"> Select all</label>
        <div>
          <button type="button" id="add-selected-trainer-pending">Add selected</button>
          <button type="button" id="ignore-selected-trainer-pending" class="secondary-action">Ignore selected</button>
        </div>
      </div>
      <div class="pending-report-table-wrapper">
        <table class="pending-report-table">
          <thead><tr><th></th><th>Instructor</th><th>Date</th><th>Class</th><th>Reason</th><th>Rule to apply</th><th>Actions</th></tr></thead>
          <tbody>${pendingRecords.map((item) => `
            <tr data-pending-id="${item.id}">
              <td><input type="checkbox" class="trainer-pending-checkbox" aria-label="Select pending record"></td>
              <td><strong>${escapeHtml(item.instructorName)}</strong></td>
              <td>${escapeHtml(item.entryDate)}</td>
              <td>${escapeHtml(item.className)}<br><small>${escapeHtml(item.classLength)} min · ${escapeHtml(item.classTime || "No time")}</small></td>
              <td>${escapeHtml(item.reason)}</td>
              <td>
                <select class="pending-rule-select" ${item.rules.length ? "" : "disabled"}>
                  <option value="">Select a rule</option>
                  ${item.rules.map((rule) => `<option value="${rule.id}">${escapeHtml(rule.earnings_code)} · ${escapeHtml(rule.activity)} · ${currency.format(Number(rule.rate))}</option>`).join("")}
                </select>
              </td>
              <td class="pending-actions">
                <button type="button" class="create-pending-rule secondary-action" ${findPendingEmployee(item) ? "" : 'disabled title="Create the employee first"'}>Create rule</button>
                <button type="button" class="add-trainer-pending" ${item.rules.length ? "" : "disabled"}>Add</button>
                <button type="button" class="ignore-trainer-pending secondary-action">Ignore</button>
              </td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>` : ""}
  `;
  result.querySelectorAll("[data-pending-id]").forEach((row) => {
    const selection = selections.get(Number(row.dataset.pendingId));
    if (selection) {
      row.querySelector(".pending-rule-select").value = selection.rule || "";
      row.querySelector(".trainer-pending-checkbox").checked = selection.checked;
    }
  });
}

function refreshTrainerPendingResult(extraMessage = "") {
  if (!trainerImportSummary) return;
  const { matched, ignored, dismissed, outside } = trainerImportSummary;
  const prefix = extraMessage ? `${extraMessage} ` : "";
  showTrainerReportResult(
    `${prefix}${matched} classes added to Quick Class Entry. ${ignored} regular or generic records were ignored automatically. ${dismissed} were manually dismissed. ${trainerPendingRecords.length} require a decision. ${outside} were outside the pay period.`,
    trainerPendingRecords,
  );
}

function addTrainerPendingRecord(record) {
  const row = document.querySelector(`[data-pending-id="${record.id}"]`);
  const ruleId = Number(row?.querySelector(".pending-rule-select").value);
  if (!ruleId) return false;
  const input = document.querySelector(
    `.quick-capture-row[data-rule-id="${ruleId}"] .quick-capture-input[data-date="${record.entryDate}"]`,
  );
  if (!input || input.disabled) return false;
  input.value = (Number(input.value) || 0) + 1;
  input.classList.add("has-value");
  trainerPendingRecords = trainerPendingRecords.filter((item) => item.id !== record.id);
  trainerImportSummary.matched += 1;
  updateQuickCaptureTotals();
  return true;
}

function updateQuickCaptureTotals() {
  let grandTotal = 0;
  document.querySelectorAll(".quick-capture-row").forEach((row) => {
    const rate = Number(row.dataset.rate);
    const quantity = [...row.querySelectorAll(".quick-capture-input")]
      .reduce((sum, input) => sum + (Number(input.value) || 0), 0);
    const total = quantity * rate;
    grandTotal += total;
    row.querySelector(".quick-row-total").textContent = currency.format(total);
  });
  document.querySelector("#quick-capture-grand-total").textContent =
    `Estimated total: ${currency.format(grandTotal)}`;
}

function renderQuickCapture() {
  const periodId = Number(document.querySelector("#quick-capture-period").value);
  const wrapper = document.querySelector("#quick-capture-wrapper");
  const guide = document.querySelector("#quick-capture-guide");
  const saveButton = document.querySelector("#save-quick-capture");
  const message = document.querySelector("#quick-capture-message");
  message.textContent = "";
  message.className = "form-message";

  if (!periodId) {
    wrapper.innerHTML = "";
    guide.textContent = "Select a pay period to begin.";
    saveButton.disabled = true;
    updateQuickCaptureTotals();
    return;
  }

  const period = periodsCache.find((item) => item.id === periodId);
  const dates = getPeriodDates(period);
  const rules = compensationRulesCache.filter((rule) =>
    rule.active &&
    rule.pay_method === "per_class" &&
    rule.effective_from <= period.end_date &&
    (!rule.effective_to || rule.effective_to >= period.start_date)
  ).sort((a, b) => {
    const first = employeesCache.find((item) => item.id === a.employee_id)?.full_name || "";
    const second = employeesCache.find((item) => item.id === b.employee_id)?.full_name || "";
    return first.localeCompare(second) || a.activity.localeCompare(b.activity);
  });

  guide.textContent = period.status === "draft"
    ? "Enter the number of classes taught each day. Leave days without activity blank."
    : "This pay period is not in Draft status. You can view Quick Class Entry, but you cannot change it.";

  if (rules.length === 0) {
    wrapper.innerHTML = '<p class="empty">There are no active per-class rules for this pay period.</p>';
    saveButton.disabled = true;
    updateQuickCaptureTotals();
    return;
  }

  const entriesByKey = new Map();
  payrollEntriesCache
    .filter((entry) => entry.pay_period_id === periodId && entry.compensation_rule_id)
    .forEach((entry) => {
      const key = `${entry.compensation_rule_id}|${entry.entry_date}`;
      const current = entriesByKey.get(key) || [];
      current.push(entry);
      entriesByKey.set(key, current);
    });

  wrapper.innerHTML = `
    <table class="quick-capture-table">
      <thead><tr>
        <th class="quick-employee">Employee</th>
        <th class="quick-rule">Rule</th>
        ${dates.map((date) => `<th>${escapeHtml(formatQuickDate(date))}</th>`).join("")}
        <th>Total</th>
      </tr></thead>
      <tbody>
        ${rules.map((rule) => {
          const employee = employeesCache.find((item) => item.id === rule.employee_id);
          const unit = "classes";
          return `<tr class="quick-capture-row" data-rule-id="${rule.id}" data-rate="${rule.rate}">
            <td class="quick-employee"><strong>${escapeHtml(employee?.full_name || `Employee #${rule.employee_id}`)}</strong><br><small>${escapeHtml(employee?.file_number || "")}</small></td>
            <td class="quick-rule"><strong>${escapeHtml(rule.activity)}</strong><br><small>${escapeHtml(rule.work_area)} · ${currency.format(Number(rule.rate))}/class</small></td>
            ${dates.map((date) => {
              const matches = entriesByKey.get(`${rule.id}|${date}`) || [];
              const duplicate = matches.length > 1;
              const value = matches.length === 1 ? Number(matches[0].quantity) : "";
              const activeOnDate = rule.effective_from <= date && (!rule.effective_to || rule.effective_to >= date);
              const disabled = period.status !== "draft" || !activeOnDate || duplicate;
              const title = duplicate ? "Duplicate entries exist. Correct them under Recent Payroll Entries." : (!activeOnDate ? "The rule is not effective on this date." : "");
              return `<td><input class="quick-capture-input ${value !== "" ? "has-value" : ""}" type="number" min="0" step="0.01" value="${value}" data-date="${date}" aria-label="${escapeHtml(`${employee?.full_name || "Employee"}, ${rule.activity}, ${date}, ${unit}`)}" title="${escapeHtml(title)}" ${disabled ? "disabled" : ""}></td>`;
            }).join("")}
            <td class="quick-row-total">$0.00</td>
          </tr>`;
        }).join("")}
      </tbody>
    </table>`;
  saveButton.disabled = period.status !== "draft";
  updateQuickCaptureTotals();
}

document.querySelector("#quick-capture-period").addEventListener("change", () => {
  trainerPendingRecords = [];
  trainerImportSummary = null;
  document.querySelector("#trainer-report-result").classList.add("field-hidden");
  renderQuickCapture();
});
document.querySelector("#quick-capture-wrapper").addEventListener("input", (event) => {
  if (event.target.matches(".quick-capture-input")) {
    event.target.classList.toggle("has-value", Number(event.target.value) > 0);
    updateQuickCaptureTotals();
  }
});

document.querySelector("#import-trainer-report").addEventListener("click", async () => {
  const periodId = Number(document.querySelector("#quick-capture-period").value);
  const file = document.querySelector("#trainer-report-file").files[0];
  if (!periodId) {
    showTrainerReportResult("Select the pay period you want to fill first.", []);
    return;
  }
  if (!file) {
    showTrainerReportResult("Select a Trainer Report CSV file.", []);
    return;
  }

  const period = periodsCache.find((item) => item.id === periodId);
  if (period.status !== "draft") {
    showTrainerReportResult("This pay period is not in Draft status and cannot be changed.", []);
    return;
  }

  const records = parseCsv(await file.text());
  const requiredHeaders = ["Instructor Name", "Class Name", "Class Date", "Class Length"];
  if (!records.length || requiredHeaders.some((header) => !(header in records[0]))) {
    showTrainerReportResult("The file does not match the expected Trainer Report format.", []);
    return;
  }

  const employeesByName = new Map(
    employeesCache
      .filter((employee) => employee.active)
      .map((employee) => [normalizeReportText(employee.full_name), employee]),
  );
  const quantities = new Map();
  const pendingRecords = [];
  let outsidePeriod = 0;
  let ignoredByPolicy = 0;
  let matchedClasses = 0;

  records.forEach((record, index) => {
    const entryDate = parseTrainerReportDate(record["Class Date"]);
    if (!entryDate || entryDate < period.start_date || entryDate > period.end_date) {
      outsidePeriod += 1;
      return;
    }
    const instructorName = record["Instructor Name"].trim();
    const normalizedInstructor = normalizeReportText(instructorName);
    const genericInstructors = new Set([
      "self - guided", "outdoor adventure guide", "mixologist",
      "terras mixologist", "wellness guide", "group sales",
    ]);
    if (genericInstructors.has(normalizedInstructor)) {
      ignoredByPolicy += 1;
      return;
    }
    const employee = employeesByName.get(normalizeReportText(instructorName));
    if (!employee) {
      pendingRecords.push({
        id: index,
        instructorName,
        entryDate,
        className: record["Class Name"],
        classLength: record["Class Length"],
        classTime: record["Class Time"],
        reason: "The instructor is not an active employee in the application.",
        rules: [],
      });
      return;
    }
    const normalizedClass = normalizeReportText(record["Class Name"]);
    const isPrivate = normalizedClass.includes("private");
    const isGroupSales = normalizedClass.includes("group sales");
    if (employee.pay_type === "salary" && !isPrivate && !isGroupSales) {
      ignoredByPolicy += 1;
      return;
    }
    const rule = selectTrainerRule(
      employee,
      record["Class Name"],
      record["Class Length"],
      entryDate,
    );
    if (!rule) {
      const availableRules = compensationRulesCache.filter((candidate) =>
        candidate.employee_id === employee.id &&
        candidate.active &&
        candidate.pay_method === "per_class" &&
        candidate.effective_from <= entryDate &&
        (!candidate.effective_to || candidate.effective_to >= entryDate)
      );
      pendingRecords.push({
        id: index,
        instructorName,
        entryDate,
        className: record["Class Name"],
        classLength: record["Class Length"],
        classTime: record["Class Time"],
        reason: isGroupSales
          ? "Review whether this Group Sales class earns an additional class payment."
          : "No unambiguous per-class rule was found.",
        rules: availableRules,
      });
      return;
    }
    const key = `${rule.id}|${entryDate}`;
    quantities.set(key, (quantities.get(key) || 0) + 1);
    matchedClasses += 1;
  });

  document.querySelectorAll(".quick-capture-input:not(:disabled)").forEach((input) => {
    const ruleId = input.closest("tr").dataset.ruleId;
    const key = `${ruleId}|${input.dataset.date}`;
    if (quantities.has(key)) {
      input.value = quantities.get(key);
      input.classList.add("has-value");
    }
  });
  updateQuickCaptureTotals();
  trainerPendingRecords = pendingRecords;
  document.querySelector("#trainer-report-result").innerHTML = "";
  trainerImportSummary = {
    matched: matchedClasses,
    ignored: ignoredByPolicy,
    dismissed: 0,
    outside: outsidePeriod,
  };
  refreshTrainerPendingResult("Report processed.");
});

document.querySelector("#trainer-report-result").addEventListener("click", (event) => {
  const row = event.target.closest("[data-pending-id]");
  const record = row
    ? trainerPendingRecords.find((item) => item.id === Number(row.dataset.pendingId))
    : null;
  if (event.target.closest(".create-pending-rule") && record) {
    openRuleDialog({ employeeId: findPendingEmployee(record)?.id, pending: record });
    return;
  }
  if (event.target.closest(".add-trainer-pending") && record) {
    if (addTrainerPendingRecord(record)) {
      refreshTrainerPendingResult("Record added.");
    } else {
      window.alert("Select the rule you want to apply first.");
    }
    return;
  }
  if (event.target.closest(".ignore-trainer-pending") && record) {
    trainerPendingRecords = trainerPendingRecords.filter((item) => item.id !== record.id);
    trainerImportSummary.dismissed += 1;
    refreshTrainerPendingResult("Record ignored.");
    return;
  }
  if (event.target.id === "select-all-trainer-pending") {
    document.querySelectorAll(".trainer-pending-checkbox").forEach((checkbox) => {
      checkbox.checked = event.target.checked;
    });
    return;
  }
  if (event.target.id === "ignore-selected-trainer-pending") {
    const selectedIds = new Set([...document.querySelectorAll(".trainer-pending-checkbox:checked")]
      .map((checkbox) => Number(checkbox.closest("tr").dataset.pendingId)));
    trainerPendingRecords = trainerPendingRecords.filter((item) => !selectedIds.has(item.id));
    trainerImportSummary.dismissed += selectedIds.size;
    refreshTrainerPendingResult(selectedIds.size ? "Records ignored." : "No records selected.");
    return;
  }
  if (event.target.id === "add-selected-trainer-pending") {
    const selectedIds = [...document.querySelectorAll(".trainer-pending-checkbox:checked")]
      .map((checkbox) => Number(checkbox.closest("tr").dataset.pendingId));
    let added = 0;
    selectedIds.forEach((id) => {
      const item = trainerPendingRecords.find((recordItem) => recordItem.id === id);
      if (item && addTrainerPendingRecord(item)) added += 1;
    });
    refreshTrainerPendingResult(
      added ? `${added} records added.` : "Select records and a rule before adding them.",
    );
  }
});

document.querySelector("#save-quick-capture").addEventListener("click", async () => {
  const button = document.querySelector("#save-quick-capture");
  const message = document.querySelector("#quick-capture-message");
  const payPeriodId = Number(document.querySelector("#quick-capture-period").value);
  const cells = [...document.querySelectorAll(".quick-capture-input:not(:disabled)")]
    .map((input) => ({
      compensation_rule_id: Number(input.closest("tr").dataset.ruleId),
      entry_date: input.dataset.date,
      quantity: Number(input.value) || 0,
    }));

  button.disabled = true;
  message.textContent = "Saving Quick Class Entry…";
  message.className = "form-message";
  try {
    const response = await fetch("/payroll-entries/quick-capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pay_period_id: payPeriodId, cells }),
    });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.detail || "Unable to save Quick Class Entry.");
    }
    const result = await response.json();
    await loadDashboard();
    const refreshedMessage = document.querySelector("#quick-capture-message");
    refreshedMessage.textContent = `Listo: ${result.created} created, ${result.updated} updated y ${result.deleted} deleted.`;
    refreshedMessage.className = "form-message success";
  } catch (error) {
    message.textContent = error.message;
    message.className = "form-message error";
    button.disabled = false;
  }
});

async function loadDashboard() {
  const status = document.querySelector("#api-status");
  const employeeTable = document.querySelector("#employee-table");
  const entryTable = document.querySelector("#entry-table");
  const periodTable = document.querySelector("#period-table");
  const summaryTable = document.querySelector("#summary-table");
  const warningList = document.querySelector("#warning-list");
  const employeeSelect = document.querySelector("#entry-employee");
  const periodSelect = document.querySelector("#entry-period");
  const periodFilter = document.querySelector("#period-filter");
  const entryEmployeeFilter = document.querySelector("#entry-employee-filter");
  const ruleEmployeeSelect = document.querySelector("#rule-employee");
  const compensationRuleTable = document.querySelector(
    "#compensation-rule-table",
  );
  const groupSalesTable = document.querySelector("#group-sales-table");

  try {
    const [
      employeesResponse,
      periodsResponse,
      entriesResponse,
      compensationRulesResponse,
      earningsCodesResponse,
      groupSalesResponse,
    ] =
      await Promise.all([
        fetch("/employees"),
        fetch("/pay-periods"),
        fetch("/payroll-entries"),
        fetch("/compensation-rules"),
        fetch("/earnings-codes"),
        fetch("/group-sales-events"),
      ]);

    if (
      !employeesResponse.ok ||
      !periodsResponse.ok ||
      !entriesResponse.ok ||
      !compensationRulesResponse.ok ||
      !earningsCodesResponse.ok ||
      !groupSalesResponse.ok
    ) {
      throw new Error("The API returned an error.");
    }

    const employees = await employeesResponse.json();
    const periods = await periodsResponse.json();
    const entries = await entriesResponse.json();
    const compensationRules = await compensationRulesResponse.json();
    const earningsCodes = await earningsCodesResponse.json();
    const groupSalesEvents = await groupSalesResponse.json();
    compensationRulesCache = compensationRules;
    employeesCache = employees;
    periodsCache = periods;
    payrollEntriesCache = entries;
    earningsCodesCache = earningsCodes;
    if (!document.querySelector(".participant-row")) {
      addGroupParticipantRow();
    }

    document.querySelectorAll(".earnings-code-select").forEach((select) => {
      const selectedValue = select.value;
      const emptyLabel = select.required
        ? "Select a code"
        : "No code";
      select.innerHTML = `
        <option value="">${emptyLabel}</option>
        ${earningsCodes
          .filter((item) => item.active)
          .map((item) => `
            <option value="${escapeHtml(item.code)}">
              ${escapeHtml(item.code)} — ${escapeHtml(item.description)}
            </option>
          `)
          .join("")}
      `;
      select.value = selectedValue;
    });
    updateCompensationValueInputs();

    const employeeNames = new Map(
      employees.map((employee) => [
        employee.id,
        employee.full_name,
      ]),
    );

    const employeesById = new Map(
      employees.map((employee) => [
        employee.id,
        employee,
      ]),
    );

    const periodStatuses = new Map(
      periods.map((period) => [
        period.id,
        period.status,
      ]),
    );

    employeeSelect.innerHTML = `
      <option value="">Select an employee</option>
      ${employees
        .filter((employee) => employee.active)
        .map(
          (employee) => `
            <option
              value="${employee.id}"
              data-rate="${employee.default_rate ?? ""}"
              data-earnings-code="${employee.earnings_code ?? ""}"
            >
              ${escapeHtml(employee.full_name)}
              (${escapeHtml(employee.file_number)})
            </option>
          `,
        )
        .join("")}
    `;

    ruleEmployeeSelect.innerHTML = `
      <option value="">Select an employee</option>
      ${employees
        .map(
          (employee) => `
            <option value="${employee.id}">
              ${escapeHtml(employee.full_name)}
            </option>
          `,
        )
        .join("")}
    `;

    refreshEntryRuleOptions();

    const payMethodLabels = {
      hourly: "Hourly",
      per_class: "Per class",
      fixed_salary: "Fixed salary",
      fixed_amount: "Fixed amount",
      percentage: "Percentage",
      shared_commission: "Shared commission",
    };
    const employeeTypeLabels = {
      salary: "Salaried employee",
      independent_contractor: "Independent contractor",
      hourly: "Hourly employee",
    };

    if (compensationRules.length === 0) {
      showEmptyRow(
        compensationRuleTable,
        14,
        "No pay rules have been created.",
      );
    } else {
      compensationRuleTable.innerHTML = compensationRules
        .map((rule) => {
          return `
            <tr>
              <td>${escapeHtml(
                employeeNames.get(rule.employee_id) ||
                `Employee #${rule.employee_id}`,
              )}</td>
              <td><strong>${escapeHtml(rule.earnings_code)}</strong></td>
              <td>${escapeHtml(payMethodLabels[rule.pay_method] || rule.pay_method)}</td>
              <td>${rule.rate !== null ? `<strong>${currency.format(Number(rule.rate))}</strong>` : "—"}</td>
              <td>${rule.percentage !== null ? `<strong>${escapeHtml(Number(rule.percentage))}%</strong>` : "—"}</td>
              <td>${escapeHtml(rule.class_type || "—")}</td>
              <td>${escapeHtml(rule.work_area)}</td>
              <td>${escapeHtml(rule.activity)}</td>
              <td>${rule.duration_minutes ? escapeHtml(rule.duration_minutes) : "—"}</td>
              <td>${escapeHtml(rule.effective_from)}</td>
              <td>${escapeHtml(rule.effective_to || "No expiration date")}</td>
              <td><span class="badge ${rule.active ? "" : "inactive"}">${rule.active ? "Active" : "Inactive"}</span></td>
              <td>${escapeHtml(rule.exception_reason || "—")}</td>
              <td>
                <button
                  type="button"
                  class="table-action edit-compensation-rule"
                  data-rule-id="${rule.id}"
                >
                  Edit
                </button>
                <button
                  type="button"
                  class="table-action delete-compensation-rule"
                  data-rule-id="${rule.id}"
                >
                  Delete
                </button>
              </td>
            </tr>
          `;
        })
        .join("");
    }

    periodSelect.innerHTML = `
      <option value="">Select a pay period</option>
      ${periods
        .map(
          (period) => `
            <option
              value="${period.id}"
              data-start="${period.start_date}"
              data-end="${period.end_date}"
            >
              ${escapeHtml(period.payroll_name)}
            </option>
          `,
        )
        .join("")}
    `;
    document.querySelector("#group-sales-period").innerHTML =
      periodSelect.innerHTML;
    const quickCapturePeriod = document.querySelector("#quick-capture-period");
    const previousQuickPeriod = quickCapturePeriod.value;
    quickCapturePeriod.innerHTML = periodSelect.innerHTML;
    quickCapturePeriod.value = previousQuickPeriod;
    renderQuickCapture();
    const operaPeriod = document.querySelector("#opera-period");
    const previousOperaPeriod = operaPeriod.value;
    operaPeriod.innerHTML = periodSelect.innerHTML;
    operaPeriod.value = previousOperaPeriod;

    if (groupSalesEvents.length === 0) {
      showEmptyRow(groupSalesTable, 6, "No Group Sales events found.");
    } else {
      groupSalesTable.innerHTML = groupSalesEvents.map((event) => `
        <tr>
          <td><strong>${escapeHtml(event.group_name)}</strong><br>${escapeHtml(event.class_name)} · ${escapeHtml(event.event_date)}</td>
          <td>${currency.format(Number(event.pool_amount))}<br>${escapeHtml(event.pool_percentage)}%</td>
          <td>${escapeHtml(event.total_hours)}</td>
          <td>${event.participants.map((item) => `${escapeHtml(item.employee_name)}: ${currency.format(Number(item.payout))}`).join("<br>")}</td>
          <td><span class="badge ${event.generated_at ? "" : "inactive"}">${event.generated_at ? "Generated" : "Pending"}</span></td>
          <td>
            <button type="button" class="table-action generate-group-sales" data-event-id="${event.id}" ${event.generated_at ? "disabled" : ""}>
              ${event.generated_at ? "Generated" : "Generate P09"}
            </button>
          </td>
        </tr>
      `).join("");
    }

    status.textContent = "API connected";
    status.className = "status online";

    document.querySelector("#employee-count").textContent =
      employees.length;

    document.querySelector("#period-count").textContent =
      periods.length;

    const selectedPeriodId = periodFilter.value;

    periodFilter.innerHTML = `
      <option value="">All pay periods</option>
      ${periods
        .map(
          (period) => `
            <option value="${period.id}">
              ${escapeHtml(period.payroll_name)}
            </option>
          `,
        )
        .join("")}
    `;

    periodFilter.value = selectedPeriodId;

    const selectedEmployeeId = entryEmployeeFilter.value;
    entryEmployeeFilter.innerHTML = `
      <option value="">All employees</option>
      ${employees
        .map((employee) => `
          <option value="${employee.id}">
            ${escapeHtml(employee.full_name)} (${escapeHtml(employee.file_number)})
          </option>
        `)
        .join("")}
    `;
    entryEmployeeFilter.value = selectedEmployeeId;

    const visibleEntries = entries.filter((entry) =>
      (!selectedPeriodId || entry.pay_period_id === Number(selectedPeriodId))
      && (!selectedEmployeeId || entry.employee_id === Number(selectedEmployeeId)),
    );

    document.querySelector("#entry-count").textContent =
      visibleEntries.length;

    if (selectedPeriodId) {
      const backendWarnings =
        await loadPayPeriodWarnings(selectedPeriodId);

      if (backendWarnings.warning_count === 0) {
        warningList.innerHTML = `
    <div class="warning-success">
      No warnings were found for this pay period.
    </div>
  `;
      } else {
        const errors = backendWarnings.warnings.filter(
          (warning) => warning.severity === "error",
        );

        const warnings = backendWarnings.warnings.filter(
          (warning) => warning.severity === "warning",
        );

        const renderWarningGroup = (title, items, className) => {
          if (items.length === 0) {
            return "";
          }

          const employeeWarningCodes = new Set([
            "missing_file_number",
            "inactive_employee",
          ]);

          const renderWarningAction = (warning) => {
            if (
              employeeWarningCodes.has(warning.code) &&
              warning.employee_id
            ) {
              return `
                <button
                  type="button"
                  class="warning-action"
                  data-action="edit-employee"
                  data-employee-id="${warning.employee_id}"
                >
                  Edit employee
                </button>
              `;
            }

            if (warning.payroll_entry_id) {
              return `
                <button
                  type="button"
                  class="warning-action"
                  data-action="edit-entry"
                  data-entry-id="${warning.payroll_entry_id}"
                >
                  Fix entry
                </button>
              `;
            }

            return "";
          };

          return `
      <div class="${className}">
        <strong>${title}</strong>
      </div>

      ${items
              .map((warning) => `
          <div class="warning-item ${className}">
            <strong>${escapeHtml(warning.code)}</strong>
            —
            ${escapeHtml(warning.message)}
            ${renderWarningAction(warning)}
          </div>
        `)
              .join("")}
    `;
        };

        warningList.innerHTML = `
    ${renderWarningGroup(
          "Critical errors — block approval and export",
          errors,
          "warning-error",
        )}

    ${renderWarningGroup(
          "Warnings — review recommended, but they do not block processing",
          warnings,
          "warning-warning",
        )}
  `;
      }
    } else {
      warningList.innerHTML = `
    <div class="warning-success">
      Select a specific pay period to view its official warnings.
    </div>
  `;
    }


    /*
      Payroll Summary

      If the user selects a specific pay period,
      use the official summary from the backend:

      GET /pay-periods/{pay_period_id}/summary

      If no pay period is selected, keep the general summary
      calculated in the frontend for "All pay periods".
    */

    if (selectedPeriodId && !selectedEmployeeId) {
      const backendSummary =
        await loadPayPeriodSummary(selectedPeriodId);

      document.querySelector("#payroll-total").textContent =
        currency.format(Number(backendSummary.total_amount));

      if (backendSummary.rows.length === 0) {
        showEmptyRow(
          summaryTable,
          3,
          "There are no payments to summarize.",
        );
      } else {
        summaryTable.innerHTML = backendSummary.rows
          .map(
            (row) => `
              <tr>
                <td>
                  <strong>
                    ${escapeHtml(row.employee_name)}
                  </strong>
                  <br>
                  <small>
                    File #: ${escapeHtml(row.file_number)}
                    ${row.earnings_code
                ? ` | Code: ${escapeHtml(row.earnings_code)}`
                : ""
              }
                  </small>
                </td>
                <td>${row.entry_count}</td>
                <td>
                  <strong>
                    ${currency.format(Number(row.total_amount))}
                  </strong>
                </td>
              </tr>
            `,
          )
          .join("");
      }
    } else {
      const totalsByEmployee = new Map();

      for (const entry of visibleEntries) {
        const current = totalsByEmployee.get(
          entry.employee_id,
        ) || {
          count: 0,
          total: 0,
        };

        current.count += 1;
        current.total += Number(entry.amount);

        totalsByEmployee.set(entry.employee_id, current);
      }

      const employeeSummaries = Array.from(
        totalsByEmployee.entries(),
      ).map(([employeeId, summary]) => ({
        employeeId,
        employeeName:
          employeeNames.get(employeeId) ||
          `Employee #${employeeId}`,
        ...summary,
      }));

      employeeSummaries.sort((first, second) =>
        first.employeeName.localeCompare(second.employeeName),
      );

      if (employeeSummaries.length === 0) {
        showEmptyRow(
          summaryTable,
          3,
          "There are no payments to summarize.",
        );
      } else {
        summaryTable.innerHTML = employeeSummaries
          .map(
            (summary) => `
              <tr>
                <td>
                  <strong>
                    ${escapeHtml(summary.employeeName)}
                  </strong>
                </td>
                <td>${summary.count}</td>
                <td>
                  <strong>
                    ${currency.format(summary.total)}
                  </strong>
                </td>
              </tr>
            `,
          )
          .join("");
      }

      const total = visibleEntries.reduce(
        (sum, entry) => sum + Number(entry.amount),
        0,
      );

      document.querySelector("#payroll-total").textContent =
        currency.format(total);
    }

    if (employees.length === 0) {
      showEmptyRow(
        employeeTable,
        7,
        "No employees have been added.",
      );
    } else {
      employeeTable.innerHTML = employees
        .map(
          (employee) => `
            <tr>
              <td>${escapeHtml(employee.file_number)}</td>
              <td>
                <strong>${escapeHtml(employee.full_name)}</strong>
              </td>
              <td>${escapeHtml(employee.role || "—")}</td>
              <td>${escapeHtml(
                employeeTypeLabels[employee.pay_type] || employee.pay_type,
              )}</td>
              <td>
                ${employee.default_rate === null
              ? "—"
              : currency.format(
                Number(employee.default_rate),
              )
            }
              </td>
              <td>
                <span
                  class="badge ${employee.active ? "" : "inactive"}"
                >
                  ${employee.active ? "Active" : "Inactive"}
                </span>
              </td>
              <td>
  <div class="entry-actions">
    <button
      type="button"
      class="table-action edit-employee"
      data-employee-id="${employee.id}"
      data-file-number="${escapeHtml(employee.file_number)}"
      data-full-name="${escapeHtml(employee.full_name)}"
      data-role="${escapeHtml(employee.role || "")}"
      data-pay-type="${escapeHtml(employee.pay_type)}"
      data-default-rate="${escapeHtml(employee.default_rate ?? "")}"
      data-earnings-code="${escapeHtml(employee.earnings_code || "")}"
      data-notes="${escapeHtml(employee.notes || "")}"
    >
      Edit
    </button>

    <button
      type="button"
      class="table-action toggle-employee-status"
      data-employee-id="${employee.id}"
      data-active="${employee.active}"
    >
      ${employee.active ? "Deactivate" : "Activer"}
    </button>
  </div>
</td>
            </tr>
          `,
        )
        .join("");
    }

    initializeEmployeeRuleMenus();
    refreshDirectoryFilters();

    if (periods.length === 0) {
      showEmptyRow(
        periodTable,
        6,
        "No pay periods have been created.",
      );
    } else {
      periodTable.innerHTML = periods
        .map(
          (period) => `
            <tr>
              <td>
                <strong>
                  ${escapeHtml(period.payroll_name)}
                </strong>
              </td>
              <td>${escapeHtml(period.start_date)}</td>
              <td>${escapeHtml(period.end_date)}</td>
              <td>
                <span class="badge">
                  ${escapeHtml(period.status)}
                </span>
              </td>
              <td>
                <select
                  class="period-status"
                  data-period-id="${period.id}"
                >
                  <option
                    value="draft"
                    ${period.status === "draft" ? "selected" : ""}
                  >
                    Draft
                  </option>
                  <option
                    value="under_review"
                    ${period.status === "under_review"
              ? "selected"
              : ""
            }
                  >
                    Under review
                  </option>
                  <option
                    value="approved"
                    ${period.status === "approved"
              ? "selected"
              : ""
            }
                  >
                    Approved
                  </option>
                  <option
                    value="exported"
                    ${period.status === "exported"
              ? "selected"
              : ""
            }
                  >
                    Exported
                  </option>
                  <option
                    value="closed"
                    ${period.status === "closed" ? "selected" : ""}
                  >
                    Closed
                  </option>
                </select>
              </td>

             <td>
  <div class="export-actions">
    <button
      type="button"
      class="table-action edit-period"
      data-period-id="${period.id}"
      data-payroll-name="${escapeHtml(period.payroll_name)}"
      data-start-date="${escapeHtml(period.start_date)}"
      data-end-date="${escapeHtml(period.end_date)}"
      data-status="${escapeHtml(period.status)}"
    >
      Edit
    </button>

    <button
      type="button"
      class="table-action export-link export-payroll-file"
      data-export-url="/pay-periods/${period.id}/export.csv"
      data-export-filename="pay-period-${period.id}-detail.csv"
    >
      Detail CSV
    </button>

    <button
      type="button"
      class="table-action export-link export-payroll-file"
      data-export-url="/pay-periods/${period.id}/export-summary.csv"
      data-export-filename="pay-period-${period.id}-summary.csv"
    >
      Summary CSV
    </button>

    <button
      type="button"
      class="table-action payroll-import-button"
      data-period-id="${period.id}"
    >
      Payroll Import
    </button>
  </div>
</td>
            </tr>
          `,
        )
        .join("");
    }

    if (visibleEntries.length === 0) {
      showEmptyRow(
        entryTable,
        7,
        "No payroll entries have been added.",
      );
    } else {
      entryTable.innerHTML = visibleEntries
        .map(
          (entry) => `
            <tr>
              <td>${escapeHtml(entry.entry_date)}</td>
              <td>
                ${escapeHtml(
            employeeNames.get(entry.employee_id) ||
            `Employee #${entry.employee_id}`,
          )}
              </td>
              <td>${escapeHtml(entry.category)}</td>
              <td>${escapeHtml(entry.quantity)}</td>
              <td>${currency.format(Number(entry.rate))}</td>
              <td>
                <strong>
                  ${currency.format(Number(entry.amount))}
                </strong>
              </td>
             <td>
  <div class="entry-actions">
    <button
      type="button"
      class="table-action edit-entry"
      data-entry-id="${entry.id}"
      data-employee-id="${entry.employee_id}"
      data-compensation-rule-id="${entry.compensation_rule_id || ""}"
      data-base-amount="${entry.base_amount || ""}"
      data-employee-name="${escapeHtml(
        employeeNames.get(entry.employee_id) ||
        `Employee #${entry.employee_id}`,
      )}"
      data-entry-date="${escapeHtml(entry.entry_date)}"
      data-category="${escapeHtml(entry.category)}"
      data-description="${escapeHtml(entry.description || "")}"
      data-quantity="${escapeHtml(entry.quantity)}"
      data-rate="${escapeHtml(entry.rate)}"
      data-earnings-code="${escapeHtml(entry.earnings_code || "")}"
      data-notes="${escapeHtml(entry.notes || "")}"
      ${periodStatuses.get(entry.pay_period_id) ===
              "draft"
              ? ""
              : "disabled"
            }
    >
      ${periodStatuses.get(entry.pay_period_id) ===
              "draft"
              ? "Edit"
              : "Locked"
            }
    </button>

    <button
      type="button"
      class="table-action delete-entry"
      data-entry-id="${entry.id}"
      ${periodStatuses.get(entry.pay_period_id) ===
              "draft"
              ? ""
              : "disabled"
            }
    >
      ${periodStatuses.get(entry.pay_period_id) ===
              "draft"
              ? "Delete"
              : "Locked"
            }
    </button>
  </div>
</td> 
            </tr>
          `,
        )
        .join("");
    }
  } catch (error) {
    status.textContent = "API disconnected";
    status.className = "status offline";

    showEmptyRow(
      employeeTable,
      7,
      "Unable to load the data.",
    );

    showEmptyRow(
      entryTable,
      7,
      "Unable to load the data.",
    );

    showEmptyRow(
      summaryTable,
      3,
      "Unable to load the summary.",
    );

    console.error(error);
  }
}

const settingsForm = document.querySelector("#settings-form");
const settingsFormMessage = document.querySelector(
  "#settings-form-message",
);

settingsForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = settingsForm.querySelector('button[type="submit"]');
  const formData = new FormData(settingsForm);
  const payload = {
    company_code: String(formData.get("company_code") || "").trim(),
    batch_id: String(formData.get("batch_id") || "").trim(),
    flsa_workweek: Number(formData.get("flsa_workweek")),
  };

  submitButton.disabled = true;
  settingsFormMessage.textContent = "Saving settings…";
  settingsFormMessage.className = "form-message";

  try {
    const response = await fetch("/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error("Unable to save settings.");
    }

    settingsFormMessage.textContent = "Settings saved.";
    settingsFormMessage.className = "form-message success";
  } catch (error) {
    settingsFormMessage.textContent = error.message;
    settingsFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

document
  .querySelector("#warning-list")
  .addEventListener("click", (event) => {
    const actionButton = event.target.closest(".warning-action");

    if (!actionButton) {
      return;
    }

    if (actionButton.dataset.action === "edit-employee") {
      const employeeButton = document.querySelector(
        `.edit-employee[data-employee-id="${actionButton.dataset.employeeId}"]`,
      );

      if (employeeButton) {
        openEmployeeEditModal(employeeButton);
      } else {
        window.alert("The related employee could not be found.");
      }
      return;
    }

    const entryButton = document.querySelector(
      `.edit-entry[data-entry-id="${actionButton.dataset.entryId}"]`,
    );

    if (!entryButton) {
      window.alert("The related payroll entry could not be found.");
      return;
    }

    if (entryButton.disabled) {
      window.alert(
        "This entry is locked. Change the pay period to Draft to correct it.",
      );
      return;
    }

    openEntryEditModal(entryButton);
  });

const compensationRuleForm = document.querySelector(
  "#compensation-rule-form",
);
const compensationRuleMessage = document.querySelector(
  "#compensation-rule-message",
);
const rulePayMethod = document.querySelector("#rule-pay-method");

function employeeIsProgramAttendant(employeeId) {
  const employee = employeesCache.find((item) => item.id === Number(employeeId));
  const role = String(employee?.role || "").trim().toLowerCase();
  return role.includes("program attendant") || ["pa", "p.a."].includes(role);
}

function updateProgramAttendantGuidance() {
  const isPa = employeeIsProgramAttendant(
    compensationRuleForm.elements.employee_id.value,
  );
  document.querySelector("#pa-rule-guidance").classList.toggle("field-hidden", !isPa);

  const hourlyOption = [...rulePayMethod.options]
    .find((option) => option.value === "hourly");
  if (hourlyOption) hourlyOption.disabled = isPa;

  const codeSelect = compensationRuleForm.elements.earnings_code;
  const p09Option = [...codeSelect.options]
    .find((option) => option.value === "P09");
  if (p09Option) p09Option.disabled = isPa;

  if (isPa && (rulePayMethod.value === "hourly" || codeSelect.value === "P09")) {
    compensationRuleMessage.textContent = "Do not configure a PA's base hourly wage or P09 here. Use Group Sales to record participation hours.";
    compensationRuleMessage.className = "form-message error";
  } else if (compensationRuleMessage.textContent.includes("For a Program Attendant")) {
    compensationRuleMessage.textContent = "";
    compensationRuleMessage.className = "form-message";
  }
}

function updateCompensationValueInputs() {
  const method = rulePayMethod.value;
  const usesPercentage = method === "percentage";
  const usesClassDetails = method === "per_class";
  const rateInput = compensationRuleForm.elements.rate;
  const percentageInput = compensationRuleForm.elements.percentage;

  document.querySelector("#rule-class-type-field").classList.toggle("field-hidden", !usesClassDetails);
  document.querySelector("#rule-duration-field").classList.toggle("field-hidden", !usesClassDetails);
  document.querySelector("#rule-rate-field").classList.toggle("field-hidden", usesPercentage);
  document.querySelector("#rule-percentage-field").classList.toggle("field-hidden", !usesPercentage);
  document.querySelector("#rule-rate-label").textContent =
    method === "fixed_amount" ? "Fixed amount" : "Class rate";

  rateInput.disabled = usesPercentage;
  rateInput.required = !usesPercentage;
  percentageInput.disabled = !usesPercentage;
  percentageInput.required = usesPercentage;

  if (usesPercentage) {
    rateInput.value = "";
  } else {
    percentageInput.value = "";
  }

  const codeSelect = compensationRuleForm.elements.earnings_code;
  const selectedCode = codeSelect.value;
  const compatibleCodes = earningsCodesCache.filter((item) =>
    item.active &&
    !["P07", "P09"].includes(item.code) &&
    item.allowed_pay_methods.split(",").includes(method)
  );
  if (compatibleCodes.length) {
    codeSelect.innerHTML = `
      <option value="">Select a code</option>
      ${compatibleCodes.map((item) => `<option value="${escapeHtml(item.code)}">${escapeHtml(item.code)} — ${escapeHtml(item.description)}</option>`).join("")}
    `;
    codeSelect.value = compatibleCodes.some((item) => item.code === selectedCode)
      ? selectedCode
      : "";
  }

  const employee = employeesCache.find(
    (item) => item.id === Number(compensationRuleForm.elements.employee_id.value),
  );
  const code = codeSelect.value;
  const role = String(employee?.role || "").toLowerCase();
  const unusual = selectedRuleEmployees().some((employee) => (
    (employee.pay_type === "salary" && ["P04", "P05"].includes(code)) ||
    (employee.pay_type === "hourly" && ["P04", "P05", "P06"].includes(code)) ||
    (employeeIsProgramAttendant(employee.id) && Boolean(code) && code !== "P09")
  ));
  document.querySelector("#rule-exception-field").classList.toggle("field-hidden", !unusual);
  compensationRuleForm.elements.exception_reason.required = unusual;
  if (!usesClassDetails) {
    compensationRuleForm.elements.class_type.value = "";
    compensationRuleForm.elements.duration_minutes.value = "";
  }
  if (!unusual) compensationRuleForm.elements.exception_reason.value = "";
  updateProgramAttendantGuidance();
}

rulePayMethod.addEventListener("change", updateCompensationValueInputs);
rulePayMethod.addEventListener("change", updateProgramAttendantGuidance);
compensationRuleForm.elements.employee_id.addEventListener(
  "change",
  () => {
    updateProgramAttendantGuidance();
    updateCompensationValueInputs();
  },
);
compensationRuleForm.elements.earnings_code.addEventListener(
  "change",
  () => {
    updateProgramAttendantGuidance();
    updateCompensationValueInputs();
  },
);
document.querySelector("#go-to-group-sales").addEventListener("click", () => {
  document.querySelector("#rule-dialog").close();
  showAppView("payroll");
  document.querySelector("#group-sales-panel").scrollIntoView({ behavior: "smooth" });
});
updateCompensationValueInputs();

compensationRuleForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = compensationRuleForm.querySelector(
    'button[type="submit"]',
  );
  const formData = new FormData(compensationRuleForm);
  const optionalText = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value || null;
  };
  const optionalNumber = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value ? Number(value) : null;
  };

  const payload = {
    employee_id: Number(compensationRuleForm.elements.employee_id.value),
    work_area: String(formData.get("work_area") || "").trim(),
    activity: String(formData.get("activity") || "").trim(),
    class_type: optionalText("class_type"),
    duration_minutes: optionalNumber("duration_minutes"),
    pay_method: String(formData.get("pay_method")),
    rate: optionalNumber("rate"),
    percentage: optionalNumber("percentage"),
    earnings_code: String(formData.get("earnings_code") || "").trim(),
    effective_from: String(formData.get("effective_from")),
    effective_to: optionalText("effective_to"),
    active: formData.get("active") !== "false",
    exception_reason: optionalText("exception_reason"),
  };
  const ruleId = formData.get("rule_id");

  if (!ruleId) {
    await submitRuleBatch(payload);
    return;
  }

  if (employeeIsProgramAttendant(payload.employee_id) && (
    payload.pay_method === "hourly" || payload.earnings_code === "P09"
  )) {
    compensationRuleMessage.textContent = "For a Program Attendant, the base hourly rate is handled outside PayrollApp, and P09 must be generated from Group Sales.";
    compensationRuleMessage.className = "form-message error";
    return;
  }

  submitButton.disabled = true;
  compensationRuleMessage.textContent = "Saving rule…";
  compensationRuleMessage.className = "form-message";

  try {
    const response = await fetch(
      ruleId ? `/compensation-rules/${ruleId}` : "/compensation-rules",
      {
      method: ruleId ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      },
    );

    if (!response.ok) {
      const error = await response.json();
      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Review the rule details.",
      );
    }

    compensationRuleForm.reset();
    compensationRuleForm.elements.rule_id.value = "";
    document.querySelector("#rule-status-field").classList.add("field-hidden");
    document.querySelector("#cancel-rule-edit").classList.add("field-hidden");
    document.querySelector("#save-rule-button").textContent = "Save rule";
    updateCompensationValueInputs();
    compensationRuleMessage.textContent = "Rule saved successfully.";
    compensationRuleMessage.className = "form-message success";
    await refreshAfterRuleChange([]);
    document.querySelector("#rule-dialog").close();
  } catch (error) {
    compensationRuleMessage.textContent = error.message;
    compensationRuleMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

document
  .querySelector("#compensation-rule-table")
  .addEventListener("click", async (event) => {
    const editButton = event.target.closest(".edit-compensation-rule");
    if (editButton) {
      const rule = compensationRulesCache.find(
        (item) => item.id === Number(editButton.dataset.ruleId),
      );
      if (!rule) return;

      openRuleDialog({ employeeId: rule.employee_id, editing: true });
      rulePayMethod.value = rule.pay_method;
      updateCompensationValueInputs();

      for (const field of [
        "employee_id", "work_area", "activity", "class_type",
        "duration_minutes", "pay_method", "rate", "percentage",
        "earnings_code", "effective_from", "effective_to", "active",
        "exception_reason",
      ]) {
        compensationRuleForm.elements[field].value =
          rule[field] === null ? "" : String(rule[field]);
      }
      compensationRuleForm.elements.rule_id.value = rule.id;
      document.querySelector("#rule-status-field").classList.remove("field-hidden");
      updateCompensationValueInputs();
      updateProgramAttendantGuidance();
      document.querySelector("#cancel-rule-edit").classList.remove("field-hidden");
      document.querySelector("#save-rule-button").textContent = "Update rule";
      document.querySelector("#rule-dialog-title").textContent = "Edit Pay Rule";
      return;
    }

    const button = event.target.closest(".delete-compensation-rule");
    if (!button) {
      return;
    }

    if (!window.confirm("Delete this pay rule?")) {
      return;
    }

    button.disabled = true;

    try {
      const response = await fetch(
        `/compensation-rules/${button.dataset.ruleId}`,
        { method: "DELETE" },
      );

      if (!response.ok) {
        throw new Error("Unable to delete the rule.");
      }

      await loadDashboard();
    } catch (error) {
      window.alert(error.message);
      button.disabled = false;
    }
  });

document.querySelector("#cancel-rule-edit").addEventListener("click", () => {
  document.querySelector("#rule-dialog").close();
  compensationRuleForm.reset();
  compensationRuleForm.elements.rule_id.value = "";
  document.querySelector("#rule-status-field").classList.add("field-hidden");
  updateCompensationValueInputs();
  document.querySelector("#cancel-rule-edit").classList.add("field-hidden");
  document.querySelector("#save-rule-button").textContent = "Save rule";
});

const employeeForm = document.querySelector("#employee-form");
const employeeFormMessage = document.querySelector(
  "#employee-form-message",
);

employeeForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = employeeForm.querySelector(
    'button[type="submit"]',
  );
  const formData = new FormData(employeeForm);

  const optionalText = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value || null;
  };

  const rateValue = String(
    formData.get("default_rate") || "",
  ).trim();

  const employee = {
    file_number: String(
      formData.get("file_number"),
    ).trim(),
    full_name: String(
      formData.get("full_name"),
    ).trim(),
    role: optionalText("role"),
    pay_type: String(formData.get("pay_type")),
    active: true,
    default_rate: rateValue ? Number(rateValue) : null,
    earnings_code: optionalText("earnings_code"),
    notes: optionalText("notes"),
  };

  submitButton.disabled = true;
  employeeFormMessage.textContent = "Saving…";
  employeeFormMessage.className = "form-message";

  try {
    const response = await fetch("/employees", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(employee),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Review the information entered.",
      );
    }

    employeeForm.reset();

    employeeFormMessage.textContent =
      "Employee saved successfully.";
    employeeFormMessage.className =
      "form-message success";

    await loadDashboard();
  } catch (error) {
    employeeFormMessage.textContent = error.message;
    employeeFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

const periodForm = document.querySelector("#period-form");
const periodFormMessage = document.querySelector(
  "#period-form-message",
);

periodForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = periodForm.querySelector(
    'button[type="submit"]',
  );
  const formData = new FormData(periodForm);

  const payPeriod = {
    start_date: String(formData.get("start_date")),
    end_date: String(formData.get("end_date")),
    payroll_name: String(
      formData.get("payroll_name"),
    ).trim(),
    status: "draft",
  };

  if (payPeriod.end_date < payPeriod.start_date) {
    periodFormMessage.textContent =
      "The end date cannot be before the start date.";
    periodFormMessage.className = "form-message error";
    return;
  }

  submitButton.disabled = true;
  periodFormMessage.textContent = "Saving…";
  periodFormMessage.className = "form-message";

  try {
    const response = await fetch("/pay-periods", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payPeriod),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Review the dates entered.",
      );
    }

    periodForm.reset();

    periodFormMessage.textContent =
      "Pay period created successfully.";
    periodFormMessage.className = "form-message success";

    await loadDashboard();
  } catch (error) {
    periodFormMessage.textContent = error.message;
    periodFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

const groupSalesForm = document.querySelector("#group-sales-form");
const groupSalesMessage = document.querySelector("#group-sales-message");
const groupParticipants = document.querySelector("#group-participants");

function addGroupParticipantRow() {
  const row = document.createElement("div");
  row.className = "participant-row";
  row.innerHTML = `
    <select name="participant_employee" required>
      <option value="">Employee</option>
      ${employeesCache.map((employee) => `
        <option value="${employee.id}">${escapeHtml(employee.full_name)}</option>
      `).join("")}
    </select>
    <input name="participant_role" type="text" placeholder="Role in event" required>
    <input name="participant_hours" type="number" min="0.01" step="0.01" placeholder="Pay-period hours" aria-label="Hours worked in the pay period" required>
    <button type="button" class="remove-participant">Remove</button>
  `;
  groupParticipants.append(row);
}

document.querySelector("#add-group-participant").addEventListener("click", addGroupParticipantRow);
groupParticipants.addEventListener("click", (event) => {
  const button = event.target.closest(".remove-participant");
  if (button && document.querySelectorAll(".participant-row").length > 1) {
    button.closest(".participant-row").remove();
  }
});

groupSalesForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(groupSalesForm);
  const participants = [...document.querySelectorAll(".participant-row")].map((row) => ({
    employee_id: Number(row.querySelector('[name="participant_employee"]').value),
    participant_role: row.querySelector('[name="participant_role"]').value.trim(),
    hours: Number(row.querySelector('[name="participant_hours"]').value),
  }));
  const payload = {
    pay_period_id: Number(formData.get("pay_period_id")),
    event_date: String(formData.get("event_date")),
    group_name: String(formData.get("group_name")).trim(),
    class_name: String(formData.get("class_name")).trim(),
    service_charge_total: Number(formData.get("service_charge_total")),
    pool_percentage: Number(formData.get("pool_percentage")),
    notes: String(formData.get("notes") || "").trim() || null,
    participants,
  };

  try {
    const response = await fetch("/group-sales-events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(typeof error.detail === "string" ? error.detail : "Review the event and its participants.");
    }
    const createdEvent = await response.json();
    if (operaGroupSalesTransactionIds.length) {
      const completionResponse = await fetch("/opera-transactions/group-sales/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transaction_ids: operaGroupSalesTransactionIds,
          group_sales_event_id: createdEvent.id,
        }),
      });
      if (!completionResponse.ok) {
        const completionError = await completionResponse.json();
        throw new Error(
          typeof completionError.detail === "string"
            ? completionError.detail
            : "The Group Sales event was saved, but its Opera transactions could not be marked as processed.",
        );
      }
      operaGroupSalesTransactionIds = [];
    }
    groupSalesForm.reset();
    groupParticipants.innerHTML = "";
    addGroupParticipantRow();
    groupSalesForm.elements.pool_percentage.value = "25";
    groupSalesMessage.textContent = "Event calculated. Review the distribution, then generate P09.";
    groupSalesMessage.className = "form-message success";
    await loadDashboard();
    if (document.querySelector("#opera-period").value) {
      await loadOperaTransactions();
    }
  } catch (error) {
    groupSalesMessage.textContent = error.message;
    groupSalesMessage.className = "form-message error";
  }
});

document.querySelector("#group-sales-table").addEventListener("click", async (event) => {
  const button = event.target.closest(".generate-group-sales");
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    const response = await fetch(`/group-sales-events/${button.dataset.eventId}/generate-payroll`, { method: "POST" });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(typeof error.detail === "string" ? error.detail : "Unable to generate payments.");
    }
    await loadDashboard();
  } catch (error) {
    window.alert(error.message);
    button.disabled = false;
  }
});

const entryForm = document.querySelector("#entry-form");
const entryFormMessage = document.querySelector(
  "#entry-form-message",
);
const entryCompensationRule = document.querySelector(
  "#entry-compensation-rule",
);
const entryBaseAmountField = document.querySelector(
  "#entry-base-amount-field",
);

function refreshEntryRuleOptions() {
  const employeeId = Number(entryForm.elements.employee_id.value);
  const entryDate = entryForm.elements.entry_date.value;
  const availableRules = compensationRulesCache.filter((rule) => {
    const dateMatches = !entryDate || (
      rule.effective_from <= entryDate &&
      (!rule.effective_to || rule.effective_to >= entryDate)
    );
    return rule.active && rule.employee_id === employeeId && dateMatches;
  });

  entryCompensationRule.innerHTML = `
    <option value="">Manual payment</option>
    ${availableRules.map((rule) => {
      const value = rule.percentage !== null
        ? `${Number(rule.percentage)}%`
        : currency.format(Number(rule.rate));
      return `
        <option
          value="${rule.id}"
          data-activity="${escapeHtml(rule.activity)}"
          data-pay-method="${escapeHtml(rule.pay_method)}"
          data-rate="${rule.rate ?? ""}"
          data-percentage="${rule.percentage ?? ""}"
          data-earnings-code="${escapeHtml(rule.earnings_code)}"
        >
          ${escapeHtml(rule.work_area)} · ${escapeHtml(rule.activity)} · ${escapeHtml(value)}
        </option>
      `;
    }).join("")}
  `;
  updateEntryCalculationFields();
  updatePaManualEntryGuidance();
}

function updatePaManualEntryGuidance() {
  const isManual = !entryCompensationRule.value;
  const isPa = employeeIsProgramAttendant(entryForm.elements.employee_id.value);
  const codeSelect = entryForm.elements.earnings_code;
  const p09Option = [...codeSelect.options]
    .find((option) => option.value === "P09");
  if (p09Option) p09Option.disabled = isManual && isPa;

  if (isManual && isPa && codeSelect.value === "P09") {
    codeSelect.value = "";
  }
  if (isManual && isPa) {
    entryFormMessage.textContent = "This PA's P09 is recorded under Service Charge Distribution using Group Sales participation hours.";
    entryFormMessage.className = "form-message";
  } else if (entryFormMessage.textContent.includes("This PA's P09")) {
    entryFormMessage.textContent = "";
  }
}

function updateEntryCalculationFields() {
  const option = entryCompensationRule.selectedOptions[0];
  const usesRule = Boolean(entryCompensationRule.value);
  const usesPercentage = ["percentage", "shared_commission"].includes(
    option?.dataset.payMethod,
  );
  const categorySelect = entryForm.elements.category;

  entryForm.elements.rate.readOnly = usesRule;
  entryForm.elements.earnings_code.readOnly = usesRule;
  entryBaseAmountField.classList.toggle("field-hidden", !usesPercentage);
  entryForm.elements.base_amount.required = usesPercentage;

  if (usesRule) {
    const activity = option.dataset.activity;
    if (![...categorySelect.options].some((item) => item.value === activity)) {
      categorySelect.add(new Option(activity, activity));
    }
    categorySelect.value = activity;
    entryForm.elements.rate.value = option.dataset.rate || "0";
    entryForm.elements.earnings_code.value = option.dataset.earningsCode;

    if (["fixed_salary", "fixed_amount", "percentage", "shared_commission"].includes(
      option.dataset.payMethod,
    )) {
      entryForm.elements.quantity.value = "1";
    }
  }
}

entryCompensationRule.addEventListener("change", () => {
  updateEntryCalculationFields();
  updatePaManualEntryGuidance();
});
entryForm.elements.employee_id.addEventListener("change", refreshEntryRuleOptions);
entryForm.elements.entry_date.addEventListener("change", refreshEntryRuleOptions);
entryForm.elements.earnings_code.addEventListener("change", updatePaManualEntryGuidance);

entryForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = entryForm.querySelector(
    'button[type="submit"]',
  );
  const formData = new FormData(entryForm);

  const optionalText = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value || null;
  };

  const payrollEntry = {
    pay_period_id: Number(formData.get("pay_period_id")),
    employee_id: Number(formData.get("employee_id")),
    entry_date: String(formData.get("entry_date")),
    category: String(formData.get("category")),
    description: optionalText("description"),
    quantity: Number(formData.get("quantity")),
    rate: formData.get("rate") === "" ? null : Number(formData.get("rate")),
    earnings_code: optionalText("earnings_code"),
    source: "manual",
    notes: optionalText("notes"),
    compensation_rule_id: formData.get("compensation_rule_id")
      ? Number(formData.get("compensation_rule_id"))
      : null,
    base_amount: formData.get("base_amount")
      ? Number(formData.get("base_amount"))
      : null,
  };

  if (
    !payrollEntry.compensation_rule_id &&
    employeeIsProgramAttendant(payrollEntry.employee_id) &&
    payrollEntry.earnings_code === "P09"
  ) {
    entryFormMessage.textContent = "A Program Attendant's P09 must be generated from Group Sales.";
    entryFormMessage.className = "form-message error";
    return;
  }

  submitButton.disabled = true;
  entryFormMessage.textContent = "Calculating and saving…";
  entryFormMessage.className = "form-message";

  try {
    const response = await fetch("/payroll-entries", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payrollEntry),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Review the payroll entry details.",
      );
    }

    const savedEntry = await response.json();

    entryForm.reset();
    updateEntryCalculationFields();

    entryFormMessage.textContent =
      `Entry saved: ${currency.format(
        Number(savedEntry.amount),
      )}`;

    entryFormMessage.className = "form-message success";

    await loadDashboard();
  } catch (error) {
    entryFormMessage.textContent = error.message;
    entryFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

document
  .querySelector("#period-filter")
  .addEventListener("change", loadDashboard);

document
  .querySelector("#entry-employee-filter")
  .addEventListener("change", loadDashboard);

document
  .querySelector("#employee-table")
  .addEventListener("click", async (event) => {
    const editButton = event.target.closest(".edit-employee");
    const toggleButton = event.target.closest(
      ".toggle-employee-status",
    );

    if (editButton) {
      openEmployeeEditModal(editButton);
      return;
    }

    if (!toggleButton) {
      return;
    }

    const employeeId = Number(toggleButton.dataset.employeeId);
    const currentActive = toggleButton.dataset.active === "true";

    toggleButton.disabled = true;
    toggleButton.textContent = "Saving…";

    try {
      const response = await fetch(
        `/employees/${employeeId}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            active: !currentActive,
          }),
        },
      );

      if (!response.ok) {
        throw new Error(
          "Unable to change the status.",
        );
      }

      await loadDashboard();
    } catch (error) {
      toggleButton.disabled = false;
      toggleButton.textContent = currentActive
        ? "Deactivate"
        : "Activer";

      window.alert(error.message);
    }
  });

document
  .querySelector("#period-table")
  .addEventListener("change", async (event) => {
    const select = event.target.closest(".period-status");

    if (!select) {
      return;
    }

    const periodId = Number(select.dataset.periodId);
    const newStatus = select.value;

    select.disabled = true;

    try {
      const response = await fetch(
        `/pay-periods/${periodId}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            status: newStatus,
          }),
        },
      );

      if (!response.ok) {
        throw new Error(
          "Unable to change the status.",
        );
      }

      await loadDashboard();
    } catch (error) {
      window.alert(error.message);
      await loadDashboard();
    }
  });
document
  .querySelector("#period-table")
  .addEventListener("click", async (event) => {
    const editButton = event.target.closest(".edit-period");
    const exportButton = event.target.closest(".export-payroll-file");
    const button = event.target.closest(".payroll-import-button");

    if (exportButton) {
      exportButton.disabled = true;
      try {
        await downloadPayrollFile(
          exportButton.dataset.exportUrl,
          exportButton.dataset.exportFilename,
        );
      } catch (error) {
        window.alert(error.message);
      } finally {
        exportButton.disabled = false;
      }
      return;
    }

    if (editButton) {
      openPeriodEditModal(editButton);
      return;
    }

    if (!button) {
      return;
    }

    const periodId = Number(button.dataset.periodId);

    button.disabled = true;
    button.textContent = "Checking…";

    try {
      const warnings = await loadPayPeriodWarnings(periodId);

      const blockingErrors = warnings.warnings.filter(
        (warning) => warning.severity === "error",
      );

      if (blockingErrors.length > 0) {
        const message = blockingErrors
          .map((warning) => `• ${warning.message}`)
          .join("\n");

        window.alert(
          `Payroll Import cannot be downloaded because this pay period has critical errors:\n\n${message}`,
        );

        return;
      }

      await downloadPayrollFile(
        "/pay-periods/" + periodId + "/payroll-import.csv",
        "payroll-import-period-" + periodId + ".csv",
      );
    } catch (error) {
      window.alert(error.message);
    } finally {
      button.disabled = false;
      button.textContent = "Payroll Import";
    }
  });

document
  .querySelector("#entry-table")
  .addEventListener("click", async (event) => {
    const editButton = event.target.closest(".edit-entry");
    const deleteButton = event.target.closest(".delete-entry");

    if (editButton && !editButton.disabled) {
      openEntryEditModal(editButton);
      return;
    }

    if (!deleteButton || deleteButton.disabled) {
      return;
    }

    const confirmed = window.confirm(
      "Delete this payroll entry? This action cannot be undone.",
    );

    if (!confirmed) {
      return;
    }

    const entryId = Number(deleteButton.dataset.entryId);

    deleteButton.disabled = true;
    deleteButton.textContent = "Eliminando…";

    try {
      const response = await fetch(
        `/payroll-entries/${entryId}`,
        {
          method: "DELETE",
        },
      );

      if (!response.ok) {
        const error = await response.json();

        throw new Error(
          typeof error.detail === "string"
            ? error.detail
            : "Unable to delete the payroll entry.",
        );
      }

      await loadDashboard();
    } catch (error) {
      window.alert(error.message);
      await loadDashboard();
    }
  });
const periodEditModal = document.querySelector("#period-edit-modal");
const periodEditForm = document.querySelector("#period-edit-form");
const periodEditFormMessage = document.querySelector(
  "#period-edit-form-message",
);

function openPeriodEditModal(button) {
  periodEditForm.reset();

  periodEditForm.elements.pay_period_id.value =
    button.dataset.periodId || "";

  periodEditForm.elements.payroll_name.value =
    button.dataset.payrollName || "";

  periodEditForm.elements.start_date.value =
    button.dataset.startDate || "";

  periodEditForm.elements.end_date.value =
    button.dataset.endDate || "";

  periodEditForm.elements.status.value =
    button.dataset.status || "draft";

  periodEditFormMessage.textContent = "";
  periodEditFormMessage.className = "form-message";

  periodEditModal.classList.remove("hidden");
}

function closePeriodEditModal() {
  periodEditModal.classList.add("hidden");
  periodEditForm.reset();

  periodEditFormMessage.textContent = "";
  periodEditFormMessage.className = "form-message";
}

document
  .querySelectorAll("[data-close-period-modal]")
  .forEach((element) => {
    element.addEventListener("click", closePeriodEditModal);
  });

periodEditForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = periodEditForm.querySelector(
    'button[type="submit"]',
  );

  const formData = new FormData(periodEditForm);
  const payPeriodId = Number(formData.get("pay_period_id"));

  const payload = {
    payroll_name: String(formData.get("payroll_name")).trim(),
    start_date: String(formData.get("start_date")),
    end_date: String(formData.get("end_date")),
    status: String(formData.get("status")),
  };

  if (payload.end_date < payload.start_date) {
    periodEditFormMessage.textContent =
      "The end date cannot be before the start date.";
    periodEditFormMessage.className = "form-message error";
    return;
  }

  submitButton.disabled = true;
  periodEditFormMessage.textContent = "Saving changes…";
  periodEditFormMessage.className = "form-message";

  try {
    const response = await fetch(`/pay-periods/${payPeriodId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Unable to update the pay period.",
      );
    }

    periodEditFormMessage.textContent =
      "Pay period updated successfully.";
    periodEditFormMessage.className = "form-message success";

    closePeriodEditModal();
    await loadDashboard();
  } catch (error) {
    periodEditFormMessage.textContent = error.message;
    periodEditFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});
const employeeEditModal = document.querySelector(
  "#employee-edit-modal",
);

const employeeEditForm = document.querySelector(
  "#employee-edit-form",
);

const employeeEditFormMessage = document.querySelector(
  "#employee-edit-form-message",
);

function openEmployeeEditModal(button) {
  employeeEditForm.reset();

  employeeEditForm.elements.employee_id.value =
    button.dataset.employeeId || "";

  employeeEditForm.elements.file_number.value =
    button.dataset.fileNumber || "";

  employeeEditForm.elements.full_name.value =
    button.dataset.fullName || "";

  employeeEditForm.elements.role.value =
    button.dataset.role || "";

  employeeEditForm.elements.pay_type.value =
    button.dataset.payType || "independent_contractor";

  employeeEditForm.elements.default_rate.value =
    button.dataset.defaultRate || "";

  employeeEditForm.elements.earnings_code.value =
    button.dataset.earningsCode || "";

  employeeEditForm.elements.notes.value =
    button.dataset.notes || "";

  employeeEditFormMessage.textContent = "";
  employeeEditFormMessage.className = "form-message";

  employeeEditModal.classList.remove("hidden");
}

function closeEmployeeEditModal() {
  employeeEditModal.classList.add("hidden");
  employeeEditForm.reset();

  employeeEditFormMessage.textContent = "";
  employeeEditFormMessage.className = "form-message";
}

document
  .querySelectorAll("[data-close-employee-modal]")
  .forEach((element) => {
    element.addEventListener("click", closeEmployeeEditModal);
  });

employeeEditForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = employeeEditForm.querySelector(
    'button[type="submit"]',
  );

  const formData = new FormData(employeeEditForm);
  const employeeId = Number(formData.get("employee_id"));

  const optionalText = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value || null;
  };

  const rateValue = String(
    formData.get("default_rate") || "",
  ).trim();

  const payload = {
    file_number: String(formData.get("file_number")).trim(),
    full_name: String(formData.get("full_name")).trim(),
    role: optionalText("role"),
    pay_type: String(formData.get("pay_type")),
    default_rate: rateValue ? Number(rateValue) : null,
    earnings_code: optionalText("earnings_code"),
    notes: optionalText("notes"),
  };

  submitButton.disabled = true;
  employeeEditFormMessage.textContent = "Saving changes…";
  employeeEditFormMessage.className = "form-message";

  try {
    const response = await fetch(`/employees/${employeeId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Unable to update the employee.",
      );
    }

    employeeEditFormMessage.textContent =
      "Employee updated successfully.";
    employeeEditFormMessage.className = "form-message success";

    closeEmployeeEditModal();
    await loadDashboard();
  } catch (error) {
    employeeEditFormMessage.textContent = error.message;
    employeeEditFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});
const entryEditModal = document.querySelector("#entry-edit-modal");
const entryEditForm = document.querySelector("#entry-edit-form");
const entryEditTitle = document.querySelector("#entry-edit-title");
const entryEditFormMessage = document.querySelector(
  "#entry-edit-form-message",
);

function openEntryEditModal(button) {
  entryEditForm.reset();

  const employeeName = button.dataset.employeeName || "Unknown employee";
  entryEditTitle.textContent = `Update Payment — ${employeeName}`;

  entryEditForm.elements.entry_id.value =
    button.dataset.entryId || "";
  entryEditForm.elements.employee_id.value = button.dataset.employeeId || "";

  const entryDate = button.dataset.entryDate;
  const employeeId = Number(button.dataset.employeeId);
  const availableRules = compensationRulesCache.filter((rule) =>
    rule.employee_id === employeeId &&
    rule.active &&
    rule.effective_from <= entryDate &&
    (!rule.effective_to || rule.effective_to >= entryDate)
  );
  entryEditForm.elements.compensation_rule_id.innerHTML = `
    <option value="">Keep current calculation</option>
    ${availableRules.map((rule) => `
      <option value="${rule.id}">
        ${escapeHtml(rule.work_area)} · ${escapeHtml(rule.activity)}
      </option>
    `).join("")}
  `;
  entryEditForm.elements.compensation_rule_id.value =
    button.dataset.compensationRuleId || "";
  entryEditForm.elements.base_amount.value = button.dataset.baseAmount || "";

  entryEditForm.elements.entry_date.value =
    button.dataset.entryDate || "";

  entryEditForm.elements.category.value =
    button.dataset.category || "";

  entryEditForm.elements.description.value =
    button.dataset.description || "";

  entryEditForm.elements.quantity.value =
    button.dataset.quantity || "";

  entryEditForm.elements.rate.value =
    button.dataset.rate || "";

  entryEditForm.elements.earnings_code.value =
    button.dataset.earningsCode || "";

  entryEditForm.elements.notes.value =
    button.dataset.notes || "";

  entryEditFormMessage.textContent = "";
  entryEditFormMessage.className = "form-message";

  entryEditModal.classList.remove("hidden");
}

function closeEntryEditModal() {
  entryEditModal.classList.add("hidden");
  entryEditForm.reset();
  entryEditTitle.textContent = "Update Payment";

  entryEditFormMessage.textContent = "";
  entryEditFormMessage.className = "form-message";
}

document
  .querySelectorAll("[data-close-entry-modal]")
  .forEach((element) => {
    element.addEventListener("click", closeEntryEditModal);
  });

entryEditForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const submitButton = entryEditForm.querySelector(
    'button[type="submit"]',
  );

  const formData = new FormData(entryEditForm);
  const entryId = Number(formData.get("entry_id"));

  const optionalText = (name) => {
    const value = String(formData.get(name) || "").trim();
    return value || null;
  };

  const payload = {
    entry_date: String(formData.get("entry_date")),
    category: String(formData.get("category")),
    description: optionalText("description"),
    quantity: Number(formData.get("quantity")),
    rate: Number(formData.get("rate")),
    earnings_code: optionalText("earnings_code"),
    notes: optionalText("notes"),
    base_amount: formData.get("base_amount")
      ? Number(formData.get("base_amount"))
      : null,
  };

  if (formData.get("compensation_rule_id")) {
    payload.compensation_rule_id = Number(
      formData.get("compensation_rule_id"),
    );
  }

  submitButton.disabled = true;
  entryEditFormMessage.textContent = "Saving changes…";
  entryEditFormMessage.className = "form-message";

  try {
    const response = await fetch(`/payroll-entries/${entryId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const error = await response.json();

      throw new Error(
        typeof error.detail === "string"
          ? error.detail
          : "Unable to update the payroll entry.",
      );
    }

    entryEditFormMessage.textContent =
      "Payroll entry updated successfully.";
    entryEditFormMessage.className = "form-message success";

    closeEntryEditModal();
    await loadDashboard();
  } catch (error) {
    entryEditFormMessage.textContent = error.message;
    entryEditFormMessage.className = "form-message error";
  } finally {
    submitButton.disabled = false;
  }
});

document
  .querySelector("#entry-employee")
  .addEventListener("change", (event) => {
    const selectedOption =
      event.target.selectedOptions[0];

    const rateInput = entryForm.querySelector(
      '[name="rate"]',
    );

    const earningsCodeInput = entryForm.querySelector(
      '[name="earnings_code"]',
    );

    rateInput.value =
      selectedOption?.dataset.rate || "";

    earningsCodeInput.value =
      selectedOption?.dataset.earningsCode || "";
  });

function findPendingEmployee(item) {
  const matches = employeesCache.filter((employee) => employee.active &&
    normalizeReportText(employee.full_name) === normalizeReportText(item.instructorName));
  return matches.length === 1 ? matches[0] : null;
}

function selectedRuleEmployees() {
  const ids = new Set([Number(compensationRuleForm.elements.employee_id.value),
    ...[...document.querySelectorAll(".rule-extra-employee:checked")].map((input) => Number(input.value))]);
  return employeesCache.filter((employee) => ids.has(employee.id));
}

function initializeRuleDialog() {
  const section = compensationRuleForm.closest("section");
  const dialog = document.createElement("dialog");
  dialog.id = "rule-dialog";
  dialog.className = "rule-dialog";
  dialog.setAttribute("aria-labelledby", "rule-dialog-title");
  dialog.innerHTML = `<div class="modal-header"><div><p class="eyebrow">Compensation</p><h2 id="rule-dialog-title">Create Pay Rule</h2></div><button type="button" id="close-rule-dialog" class="modal-close" aria-label="Close">×</button></div><p id="rule-dialog-help" class="section-help"></p>`;
  document.body.append(dialog);
  dialog.append(document.querySelector("#pa-rule-guidance"), compensationRuleForm);
  const createButton = document.createElement("button");
  createButton.type = "button";
  createButton.className = "table-action";
  createButton.textContent = "Create rule";
  section.querySelector(".panel-heading").append(createButton);
  createButton.addEventListener("click", () => openRuleDialog({}));
  const extras = document.createElement("details");
  extras.id = "rule-extra-workers";
  extras.className = "rule-extra-workers full-width";
  extras.innerHTML = `<summary>Apply to additional employees</summary><p>Independent copies will be created. Future changes will affect only the rule you edit.</p><label>Find employee<input type="search" id="rule-extra-search" placeholder="Name or File #"></label><div id="rule-extra-list"></div>`;
  const preview = document.createElement("div");
  preview.id = "rule-batch-preview";
  preview.className = "full-width";
  preview.setAttribute("aria-live", "polite");
  compensationRuleForm.querySelector(".form-actions").before(extras, preview);
  document.querySelector("#close-rule-dialog").addEventListener("click", () => {
    if (!ruleDialogBusy) dialog.close();
  });
  dialog.addEventListener("cancel", (event) => {
    if (ruleDialogBusy) event.preventDefault();
  });
  dialog.addEventListener("close", () => {
    compensationRuleForm.reset();
    compensationRuleForm.elements.rule_id.value = "";
    compensationRuleForm.elements.employee_id.disabled = false;
    ruleDialogContext = {};
    ruleBatchPreview = null;
  });
  compensationRuleForm.addEventListener("input", () => {
    ruleBatchPreview = null;
    preview.innerHTML = "";
    if (!compensationRuleForm.elements.rule_id.value) {
      document.querySelector("#save-rule-button").textContent = "Review rule";
    }
  });
  compensationRuleForm.addEventListener("change", () => {
    ruleBatchPreview = null;
    preview.innerHTML = "";
    const primary = compensationRuleForm.elements.employee_id.value;
    document.querySelectorAll(".rule-extra-employee").forEach((input) => {
      input.disabled = input.value === primary;
      if (input.disabled) input.checked = false;
    });
    updateCompensationValueInputs();
    if (!compensationRuleForm.elements.rule_id.value) {
      document.querySelector("#save-rule-button").textContent = "Review rule";
    }
  });
  document.querySelector("#rule-extra-search").addEventListener("input", (event) => {
    const query = normalizeReportText(event.target.value);
    document.querySelectorAll("#rule-extra-list label").forEach((label) => {
      label.classList.toggle("field-hidden", !normalizeReportText(label.textContent).includes(query));
    });
  });
  document.querySelector("#employee-table").addEventListener("click", (event) => {
    const button = event.target.closest(".create-employee-rule");
    if (!button) return;
    button.closest("details").open = false;
    openRuleDialog({ employeeId: Number(button.dataset.employeeId) });
  });
}

function initializeEmployeeRuleMenus() {
  document.querySelectorAll("#employee-table .edit-employee").forEach((editButton) => {
    const actions = editButton.closest(".entry-actions");
    if (actions.closest("details")) return;
    const menu = document.createElement("details");
    menu.className = "employee-rule-menu";
    menu.innerHTML = '<summary class="table-action">⋯ Actions</summary>';
    actions.before(menu);
    menu.append(actions);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "table-action create-employee-rule";
    button.dataset.employeeId = editButton.dataset.employeeId;
    button.textContent = "Create rule";
    button.disabled = !employeesCache.find((employee) => employee.id === Number(editButton.dataset.employeeId))?.active;
    actions.append(button);
  });
}

function openRuleDialog({ employeeId, pending = null, editing = false }) {
  ruleDialogContext = { pendingId: pending?.id, editing };
  ruleBatchPreview = null;
  compensationRuleForm.reset();
  compensationRuleForm.elements.rule_id.value = "";
  compensationRuleForm.elements.employee_id.value = employeeId || "";
  compensationRuleForm.elements.employee_id.disabled = Boolean(pending);
  compensationRuleMessage.textContent = "";
  compensationRuleMessage.className = "form-message";
  document.querySelector("#rule-batch-preview").innerHTML = "";
  document.querySelector("#rule-status-field").classList.toggle("field-hidden", !editing);
  document.querySelector("#rule-extra-workers").classList.toggle("field-hidden", editing);
  document.querySelector("#rule-extra-workers").open = false;
  document.querySelector("#rule-extra-list").innerHTML = employeesCache.filter((employee) => employee.active)
    .map((employee) => `<label><input type="checkbox" class="rule-extra-employee" value="${employee.id}" ${employee.id === employeeId ? "disabled" : ""}><span>${escapeHtml(employee.full_name)} <small>(${escapeHtml(employee.file_number)})</small></span></label>`).join("");
  [...rulePayMethod.options].forEach((option) => {
    option.disabled = Boolean(pending) && option.value !== "per_class";
  });
  if (pending) {
    compensationRuleForm.elements.activity.value = pending.className;
    compensationRuleForm.elements.class_type.value = pending.className;
    compensationRuleForm.elements.duration_minutes.value = Number(pending.classLength) || "";
    compensationRuleForm.elements.effective_from.value = pending.entryDate;
  }
  const employee = employeesCache.find((item) => item.id === employeeId);
  document.querySelector("#rule-dialog-title").textContent = `Create rule${employee ? ` — ${employee.full_name}` : ""}`;
  document.querySelector("#rule-dialog-help").textContent = pending
    ? "This per-class rule will become available in the pending record. Complete the work area, rate, and code; no payment will be added automatically."
    : "Complete the details and review the selected employees before confirming.";
  document.querySelector("#cancel-rule-edit").classList.remove("field-hidden");
  document.querySelector("#cancel-rule-edit").textContent = "Cancel";
  document.querySelector("#save-rule-button").textContent = "Review rule";
  updateCompensationValueInputs();
  document.querySelector("#rule-dialog").showModal();
}

async function refreshAfterRuleChange(savedRules) {
  const quantities = new Map([...document.querySelectorAll(".quick-capture-input")].map((input) =>
    [`${input.closest("tr").dataset.ruleId}|${input.dataset.date}`, input.value]));
  const pendingId = ruleDialogContext.pendingId;
  await loadDashboard();
  document.querySelectorAll(".quick-capture-input").forEach((input) => {
    const key = `${input.closest("tr").dataset.ruleId}|${input.dataset.date}`;
    if (quantities.has(key)) input.value = quantities.get(key);
    input.classList.toggle("has-value", Number(input.value) > 0);
  });
  updateQuickCaptureTotals();
  trainerPendingRecords.forEach((item) => {
    const employee = findPendingEmployee(item);
    item.rules = compensationRulesCache.filter((rule) => rule.employee_id === employee?.id && rule.active &&
      rule.pay_method === "per_class" && rule.effective_from <= item.entryDate &&
      (!rule.effective_to || rule.effective_to >= item.entryDate));
  });
  refreshTrainerPendingResult("Rules updated. Unsaved quantities and pending decisions were preserved.");
  const source = trainerPendingRecords.find((item) => item.id === pendingId);
  if (source) {
    const newRule = savedRules.find((rule) => source.rules.some((available) => available.id === rule.id));
    const select = document.querySelector(`[data-pending-id="${source.id}"] .pending-rule-select`);
    if (newRule && select) select.value = String(newRule.id);
  }
}

async function submitRuleBatch(rule) {
  if (ruleDialogBusy) return;
  const source = trainerPendingRecords.find((item) => item.id === ruleDialogContext.pendingId);
  if (source && (rule.pay_method !== "per_class" || rule.effective_from > source.entryDate ||
      (rule.effective_to && rule.effective_to < source.entryDate))) {
    compensationRuleMessage.textContent = "The rule must be per class and effective on the pending record date.";
    compensationRuleMessage.className = "form-message error";
    return;
  }
  const batch = { rule, additional_employee_ids: selectedRuleEmployees()
    .map((employee) => employee.id).filter((id) => id !== rule.employee_id) };
  const signature = JSON.stringify(batch);
  const confirmed = ruleBatchPreview?.signature === signature && ruleBatchPreview.valid;
  const controls = [...compensationRuleForm.querySelectorAll("input, select, textarea, button")]
    .map((input) => [input, input.disabled]);
  ruleDialogBusy = true;
  controls.forEach(([input]) => { input.disabled = true; });
  try {
    const response = await fetch(confirmed ? "/compensation-rules/batch" : "/compensation-rules/batch-preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: signature,
    });
    const result = await response.json();
    if (!response.ok) {
      ruleBatchPreview = null;
      throw new Error(typeof result.detail === "string" ? result.detail : result.detail?.message || "Review the rule details.");
    }
    if (!confirmed) {
      ruleBatchPreview = { signature, valid: result.valid };
      document.querySelector("#rule-batch-preview").innerHTML = `<strong>Review before saving</strong><ul>${result.rows.map((row) => `<li><strong>${escapeHtml(row.employee_name)}</strong>: ${escapeHtml(row.message)}</li>`).join("")}</ul>`;
      compensationRuleMessage.textContent = result.valid
        ? `The system will create ${result.rows.length} independent rules. Select Confirm to save them.`
        : "No rules were saved. Resolve the conflicts or clear the affected employees.";
      compensationRuleMessage.className = `form-message ${result.valid ? "" : "error"}`;
      document.querySelector("#save-rule-button").textContent = result.valid ? "Confirm and create rules" : "Review again";
    } else {
      ruleBatchPreview = null;
      await refreshAfterRuleChange(result);
      document.querySelector("#rule-dialog").close();
    }
  } catch (error) {
    compensationRuleMessage.textContent = error.message;
    compensationRuleMessage.className = "form-message error";
  } finally {
    controls.forEach(([input, disabled]) => { input.disabled = disabled; });
    ruleDialogBusy = false;
  }
}

function initializeDirectoryFilters() {
  const selectField = (name, label, options) => `<label>${label}<select name="${name}"><option value="">All</option>${options.map(([value, text]) => `<option value="${value}">${text}</option>`).join("")}</select></label>`;
  for (const kind of ["employee", "rule"]) {
    const table = document.querySelector(kind === "employee" ? "#employee-table" : "#compensation-rule-table");
    const form = document.createElement("form");
    form.id = `${kind}-directory-filters`;
    form.className = "directory-filters";
    form.setAttribute("aria-label", kind === "employee" ? "Employee filters" : "Pay rule filters");
    form.innerHTML = `
      <label class="directory-search">Search<input type="search" name="query" placeholder="${kind === "employee" ? "Name, File #, or role" : "Name, File #, work area, or activity"}"></label>
      ${kind === "employee"
        ? selectField("classification", "Classification", [["salary", "Salaried"], ["hourly", "Hourly"], ["independent_contractor", "Independent contractor"]])
        : selectField("employee", "Employee", []) + selectField("method", "Payment method", [["per_class", "Per class"], ["percentage", "Percentage"], ["fixed_amount", "Fixed amount"]]) + selectField("code", "Earnings code", [])}
      ${selectField("state", "Status", [["true", "Active"], ["false", "Inactive"]])}
      <button type="reset" class="table-action">Clear filters</button>
      <p class="directory-filter-count" aria-live="polite"></p>`;
    table.closest(".table-wrapper").before(form);
    form.addEventListener("submit", (event) => event.preventDefault());
    form.addEventListener("input", () => applyDirectoryFilters(kind));
    form.addEventListener("change", () => applyDirectoryFilters(kind));
    form.addEventListener("reset", () => setTimeout(() => applyDirectoryFilters(kind), 0));
  }
}

function refreshDirectoryFilters() {
  const form = document.querySelector("#rule-directory-filters");
  const populate = (select, options) => {
    const previous = select.value;
    select.innerHTML = '<option value="">All</option>' + options.map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join("");
    select.value = options.some(([value]) => String(value) === previous) ? previous : "";
  };
  populate(form.elements.employee, employeesCache.map((employee) => [employee.id, employee.full_name]));
  populate(form.elements.code, [...new Set(compensationRulesCache.map((rule) => rule.earnings_code))].sort().map((code) => [code, code]));
  applyDirectoryFilters("employee");
  applyDirectoryFilters("rule");
}

function applyDirectoryFilters(kind) {
  const form = document.querySelector(`#${kind}-directory-filters`);
  const table = document.querySelector(kind === "employee" ? "#employee-table" : "#compensation-rule-table");
  const query = normalizeReportText(form.elements.query.value);
  table.querySelector(".directory-no-results")?.remove();
  let visible = 0;
  let total = 0;
  for (const row of table.rows) {
    const button = row.querySelector(kind === "employee" ? ".edit-employee" : ".edit-compensation-rule");
    if (!button) continue;
    const rule = kind === "rule" ? compensationRulesCache.find((item) => item.id === Number(button.dataset.ruleId)) : null;
    const employee = employeesCache.find((item) => item.id === (rule ? rule.employee_id : Number(button.dataset.employeeId)));
    const record = rule || employee;
    if (!record) continue;
    total += 1;
    const text = [employee?.full_name, employee?.file_number, employee?.role, rule?.work_area, rule?.activity, rule?.class_type].filter(Boolean).join(" ");
    const matches = normalizeReportText(text).includes(query)
      && (!form.elements.state.value || String(record.active) === form.elements.state.value)
      && (kind === "employee"
        ? (!form.elements.classification.value || employee.pay_type === form.elements.classification.value)
        : (!form.elements.employee.value || String(rule.employee_id) === form.elements.employee.value)
          && (!form.elements.method.value || rule.pay_method === form.elements.method.value)
          && (!form.elements.code.value || rule.earnings_code === form.elements.code.value));
    row.hidden = !matches;
    if (matches) visible += 1;
  }
  form.querySelector(".directory-filter-count").textContent = `Showing ${visible} of ${total} ${kind === "employee" ? "employees" : "rules"}`;
  if (total && !visible) {
    table.insertAdjacentHTML("beforeend", `<tr class="directory-no-results"><td class="empty" colspan="${kind === "employee" ? 7 : 14}">No results match these filters.</td></tr>`);
  }
}

function operaSelectedTransactions() {
  return operaTransactionsCache.filter((item) => operaSelectedIds.has(item.id));
}

function renderOperaCodeFilters() {
  const container = document.querySelector("#opera-code-filters");
  const existing = new Set(
    [...container.querySelectorAll("input:checked")].map((input) => input.value),
  );
  const codes = [...new Set(operaTransactionsCache.map((item) => item.opera_code))].sort();
  container.innerHTML = codes.map((code) => {
    const rows = operaTransactionsCache.filter((item) => item.opera_code === code);
    const total = rows.reduce((sum, item) => sum + Number(item.amount), 0);
    const checked = existing.size === 0 || existing.has(code);
    return `<label class="opera-code-filter"><input type="checkbox" value="${escapeHtml(code)}" ${checked ? "checked" : ""}> ${escapeHtml(code)} <small>${rows.length} · ${currency.format(total)}</small></label>`;
  }).join("");
}

function filteredOperaTransactions() {
  const selectedCodes = new Set(
    [...document.querySelectorAll("#opera-code-filters input:checked")]
      .map((input) => input.value),
  );
  const statusFilter = document.querySelector("#opera-status-filter").value;
  const query = normalizeReportText(document.querySelector("#opera-search").value);
  return operaTransactionsCache.filter((item) => {
    const searchable = [
      item.opera_code,
      item.reference_name,
      item.detail_description,
      item.opera_description,
      item.guest_name,
      item.amount,
      item.employee_name,
    ].filter((value) => value !== null && value !== undefined).join(" ");
    return selectedCodes.has(item.opera_code)
      && (statusFilter === "all" || item.status === statusFilter)
      && (!query || normalizeReportText(searchable).includes(query));
  });
}

function renderOperaTransactions() {
  const table = document.querySelector("#opera-transactions-table");
  const visible = filteredOperaTransactions();
  const visibleIds = new Set(visible.map((item) => item.id));
  operaSelectedIds = new Set([...operaSelectedIds].filter((id) => visibleIds.has(id)));
  if (!visible.length) {
    showEmptyRow(table, 11, "No Opera transactions match the selected filters.");
  } else {
    table.innerHTML = visible.map((item) => {
      const suggestions = (item.suggested_employee_ids || [])
        .map((id) => employeesCache.find((employee) => employee.id === id)?.full_name)
        .filter(Boolean);
      const assignment = item.status === "processed"
        ? `${escapeHtml(item.employee_name || (item.destination === "group_sales" ? "Group Sales" : "—"))}<br><small>${escapeHtml(item.earnings_code || "")}</small>`
        : suggestions.length
          ? `<small>Possible: ${suggestions.map(escapeHtml).join(", ")}</small>`
          : "<small>No employee suggestion</small>";
      return `<tr data-opera-id="${item.id}">
        <td><input class="opera-row-checkbox" type="checkbox" aria-label="Select Opera transaction ${item.id}" ${operaSelectedIds.has(item.id) ? "checked" : ""} ${item.status === "processed" ? "disabled" : ""}></td>
        <td><span class="opera-status ${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td>
        <td>${escapeHtml(item.transaction_date)}</td>
        <td>${escapeHtml(item.transaction_time)}</td>
        <td><strong>${escapeHtml(item.opera_code)}</strong><br><small>${escapeHtml(item.opera_description)}</small></td>
        <td><span class="opera-transaction-detail">${escapeHtml(item.reference_name || "—")}</span><small>Guest: ${escapeHtml(item.guest_name || "—")}</small></td>
        <td><span class="opera-transaction-detail">${escapeHtml(item.detail_description || item.opera_description)}</span></td>
        <td>${currency.format(Number(item.debit))}</td>
        <td>${currency.format(Number(item.credit))}</td>
        <td><strong>${currency.format(Number(item.amount))}</strong></td>
        <td>${assignment}</td>
      </tr>`;
    }).join("");
  }
  const debit = visible.reduce((sum, item) => sum + Number(item.debit), 0);
  const credit = visible.reduce((sum, item) => sum + Number(item.credit), 0);
  const net = visible.reduce((sum, item) => sum + Number(item.amount), 0);
  document.querySelector("#opera-filter-summary").innerHTML = `<strong>${visible.length} transactions</strong> · Debit ${currency.format(debit)} · Credit ${currency.format(credit)} · Net ${currency.format(net)}`;
  const allSelectable = visible.filter((item) => item.status !== "processed");
  const selectAll = document.querySelector("#opera-select-all");
  selectAll.checked = allSelectable.length > 0 && allSelectable.every((item) => operaSelectedIds.has(item.id));
  selectAll.indeterminate = !selectAll.checked && allSelectable.some((item) => operaSelectedIds.has(item.id));
  const selected = operaSelectedTransactions();
  document.querySelector("#assign-opera-selected").disabled = !selected.length || selected.some((item) => item.status !== "pending");
  document.querySelector("#ignore-opera-selected").disabled = !selected.length || selected.some((item) => item.status !== "pending");
  document.querySelector("#restore-opera-selected").disabled = !selected.length || selected.some((item) => item.status !== "ignored");
}

async function loadOperaTransactions() {
  const periodId = Number(document.querySelector("#opera-period").value);
  const workspace = document.querySelector("#opera-workspace");
  if (!periodId) {
    operaTransactionsCache = [];
    operaSelectedIds.clear();
    workspace.classList.add("field-hidden");
    return;
  }
  const response = await fetch(`/opera-transactions?pay_period_id=${periodId}`);
  if (!response.ok) throw new Error("Unable to load Opera transactions.");
  operaTransactionsCache = await response.json();
  operaSelectedIds.clear();
  workspace.classList.remove("field-hidden");
  renderOperaCodeFilters();
  renderOperaTransactions();
}

function refreshOperaRuleOptions() {
  const employeeId = Number(document.querySelector("#opera-employee").value);
  const code = document.querySelector("#opera-earnings-code").value;
  const select = document.querySelector("#opera-compensation-rule");
  const dates = operaSelectedTransactions().map((item) => item.transaction_date);
  const rules = compensationRulesCache.filter((rule) => rule.active
    && rule.employee_id === employeeId
    && rule.earnings_code === code
    && dates.every((date) => rule.effective_from <= date && (!rule.effective_to || rule.effective_to >= date)));
  select.innerHTML = `<option value="">${code === "P07" ? "No rule — transfer actual gratuity" : "Select a matching rule"}</option>${rules.map((rule) => {
    const value = rule.percentage !== null ? `${Number(rule.percentage)}%` : currency.format(Number(rule.rate));
    return `<option value="${rule.id}">${escapeHtml(rule.activity)} · ${escapeHtml(rule.pay_method)} · ${escapeHtml(value)}</option>`;
  }).join("")}`;
  const guidance = document.querySelector("#opera-assignment-guidance");
  if (code === "P06") {
    guidance.innerHTML = "<strong>Private commission</strong><span>The Opera net amount becomes the commission base. The selected percentage rule calculates the employee payment.</span>";
  } else if (code === "P07") {
    guidance.innerHTML = "<strong>Gratuity</strong><span>The actual Opera net amount will be transferred directly to the employee.</span>";
  } else {
    guidance.innerHTML = "<strong>Rule-based payment</strong><span>Select the employee rule that determines the payroll amount. Opera codes and payroll earnings codes remain separate.</span>";
  }
}

function updateOperaAssignmentDestination() {
  const isGroupSales = document.querySelector("#opera-destination").value === "group_sales";
  document.querySelector("#opera-employee-field").classList.toggle("field-hidden", isGroupSales);
  document.querySelector("#opera-earnings-code-field").classList.toggle("field-hidden", isGroupSales);
  document.querySelector("#opera-rule-field").classList.toggle("field-hidden", isGroupSales);
  document.querySelector("#opera-employee").required = !isGroupSales;
  document.querySelector("#opera-earnings-code").required = !isGroupSales;
  document.querySelector("#confirm-opera-assignment").textContent = isGroupSales
    ? "Prepare Group Sales"
    : "Create payroll entries";
  if (isGroupSales) {
    document.querySelector("#opera-assignment-guidance").innerHTML = "<strong>Group Sales service charge</strong><span>The selected net amount will populate Service Charge Distribution. Add every participant and their pay-period hours before saving; P09 is generated only from that distribution.</span>";
  } else {
    refreshOperaRuleOptions();
  }
}

function openOperaAssignmentDialog() {
  const selected = operaSelectedTransactions();
  if (!selected.length || selected.some((item) => item.status !== "pending")) return;
  const total = selected.reduce((sum, item) => sum + Number(item.amount), 0);
  document.querySelector("#opera-assignment-summary").textContent = `${selected.length} selected transactions · Net ${currency.format(total)}`;
  const employeeSelect = document.querySelector("#opera-employee");
  employeeSelect.innerHTML = `<option value="">Select an employee</option>${employeesCache.filter((employee) => employee.active).map((employee) => `<option value="${employee.id}">${escapeHtml(employee.full_name)} (${escapeHtml(employee.file_number)})</option>`).join("")}`;
  const firstSuggestions = selected[0].suggested_employee_ids || [];
  const sharedSuggestion = firstSuggestions.find((id) => selected.every((item) => (item.suggested_employee_ids || []).includes(id)));
  if (sharedSuggestion) employeeSelect.value = String(sharedSuggestion);
  document.querySelector("#opera-earnings-code").innerHTML = `<option value="">Select a code</option>${earningsCodesCache.filter((item) => item.active && item.code !== "P09").map((item) => `<option value="${escapeHtml(item.code)}">${escapeHtml(item.code)} — ${escapeHtml(item.description)}</option>`).join("")}`;
  document.querySelector("#opera-destination").value = "payroll";
  document.querySelector("#opera-assignment-message").textContent = "";
  updateOperaAssignmentDestination();
  document.querySelector("#opera-assignment-dialog").showModal();
}

async function updateSelectedOperaStatus(status) {
  const ids = [...operaSelectedIds];
  if (!ids.length) return;
  const response = await fetch("/opera-transactions/status", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transaction_ids: ids, status }),
  });
  if (!response.ok) {
    const error = await response.json();
    window.alert(typeof error.detail === "string" ? error.detail : "Unable to update the selected transactions.");
    return;
  }
  await loadOperaTransactions();
}

document.querySelector("#opera-import-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = document.querySelector("#import-opera-report");
  const message = document.querySelector("#opera-import-message");
  const periodId = Number(form.elements.pay_period_id.value);
  const file = form.elements.opera_file.files[0];
  if (!periodId || !file) return;
  button.disabled = true;
  message.textContent = "Reading and validating the Opera report…";
  message.className = "form-message full-width";
  try {
    const response = await fetch(`/opera-imports?pay_period_id=${periodId}&filename=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: file,
    });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(typeof error.detail === "string" ? error.detail : "Unable to import the Opera report.");
    }
    const result = await response.json();
    message.textContent = `${result.imported} transactions imported. ${result.duplicates} duplicates and ${result.outside_pay_period} outside the pay period were skipped.`;
    message.className = "form-message success full-width";
    form.elements.opera_file.value = "";
    await loadOperaTransactions();
  } catch (error) {
    message.textContent = error.message;
    message.className = "form-message error full-width";
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#opera-period").addEventListener("change", () => {
  loadOperaTransactions().catch((error) => window.alert(error.message));
});
document.querySelector("#opera-code-filters").addEventListener("change", renderOperaTransactions);
document.querySelector("#opera-status-filter").addEventListener("change", renderOperaTransactions);
document.querySelector("#opera-search").addEventListener("input", renderOperaTransactions);
document.querySelector("#opera-transactions-table").addEventListener("change", (event) => {
  const checkbox = event.target.closest(".opera-row-checkbox");
  if (!checkbox) return;
  const id = Number(checkbox.closest("tr").dataset.operaId);
  if (checkbox.checked) operaSelectedIds.add(id); else operaSelectedIds.delete(id);
  renderOperaTransactions();
});
document.querySelector("#opera-select-all").addEventListener("change", (event) => {
  filteredOperaTransactions().filter((item) => item.status !== "processed").forEach((item) => {
    if (event.target.checked) operaSelectedIds.add(item.id); else operaSelectedIds.delete(item.id);
  });
  renderOperaTransactions();
});
document.querySelector("#assign-opera-selected").addEventListener("click", openOperaAssignmentDialog);
document.querySelector("#ignore-opera-selected").addEventListener("click", () => updateSelectedOperaStatus("ignored"));
document.querySelector("#restore-opera-selected").addEventListener("click", () => updateSelectedOperaStatus("pending"));
document.querySelector("#close-opera-assignment").addEventListener("click", () => document.querySelector("#opera-assignment-dialog").close());
document.querySelector("#cancel-opera-assignment").addEventListener("click", () => document.querySelector("#opera-assignment-dialog").close());
document.querySelector("#opera-destination").addEventListener("change", updateOperaAssignmentDestination);
document.querySelector("#opera-employee").addEventListener("change", refreshOperaRuleOptions);
document.querySelector("#opera-earnings-code").addEventListener("change", refreshOperaRuleOptions);

document.querySelector("#opera-assignment-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = document.querySelector("#confirm-opera-assignment");
  const message = document.querySelector("#opera-assignment-message");
  const ids = [...operaSelectedIds];
  button.disabled = true;
  message.textContent = "Processing selected transactions…";
  message.className = "form-message";
  try {
    if (form.elements.destination.value === "group_sales") {
      const response = await fetch("/opera-transactions/group-sales/prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transaction_ids: ids }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(typeof error.detail === "string" ? error.detail : "Unable to prepare Group Sales.");
      }
      const prepared = await response.json();
      operaGroupSalesTransactionIds = prepared.transaction_ids;
      groupSalesForm.elements.pay_period_id.value = String(prepared.pay_period_id);
      groupSalesForm.elements.event_date.value = prepared.event_date;
      groupSalesForm.elements.group_name.value = prepared.group_name;
      groupSalesForm.elements.class_name.value = prepared.class_name;
      groupSalesForm.elements.service_charge_total.value = prepared.service_charge_total;
      groupSalesForm.elements.notes.value = prepared.notes;
      document.querySelector("#opera-assignment-dialog").close();
      showAppView("payroll");
      document.querySelector("#group-sales-panel").scrollIntoView({ behavior: "smooth", block: "start" });
      groupSalesMessage.textContent = "Opera charges prepared. Add all participants and their pay-period hours, then save and calculate.";
      groupSalesMessage.className = "form-message success";
    } else {
      const response = await fetch("/opera-transactions/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transaction_ids: ids,
          employee_id: Number(form.elements.employee_id.value),
          earnings_code: form.elements.earnings_code.value,
          compensation_rule_id: Number(form.elements.compensation_rule_id.value) || null,
          notes: form.elements.notes.value.trim() || null,
        }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(typeof error.detail === "string" ? error.detail : "Unable to create payroll entries.");
      }
      document.querySelector("#opera-assignment-dialog").close();
      await loadDashboard();
      await loadOperaTransactions();
    }
  } catch (error) {
    message.textContent = error.message;
    message.className = "form-message error";
  } finally {
    button.disabled = false;
  }
});

initializeRuleDialog();
initializeDirectoryFilters();
showAppView(window.location.hash.slice(1), false);

const initializePayrollModule = () => {
  loadPayrollSettings().catch((error) => {
    const status = document.querySelector("#api-status");
    status.textContent = "API disconnected";
    status.className = "status offline";
    console.error(error);
  });
  loadDashboard().catch((error) => console.error(error));
};

window.addEventListener("classSetupPayrollSession", (event) => {
  if (event.detail?.authenticated) {
    initializePayrollModule();
  }
});

if (window.parent === window) {
  initializePayrollModule();
}

