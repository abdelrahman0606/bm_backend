const ChartOfAccount = require("../models/chartOfAccountModel");
const { normalBalanceOf } = require("../accountingConstants");

/**
 * A standard chart of accounts, offered as a starting point.
 *
 * Deliberately generic: no country's tax accounts, no industry's cost
 * structure, no currency in a name. A company installs it, renames what it
 * calls things differently, deletes what it does not need and adds what it
 * does — all of which is possible because nothing has posted yet.
 *
 * Codes follow the usual decimal convention (1xxx assets, 2xxx liabilities,
 * 3xxx equity, 4xxx revenue, 5xxx cost of sales, 6xxx operating expenses,
 * 7xxx other) so an accountant can read the chart without a legend.
 *
 * `defaultFor` marks the accounts the module's own automatic entries want, so
 * installing the chart can also fill in `settings.defaultAccounts` and a
 * company is not left hunting for which account payroll should post to.
 */
const TEMPLATE = [
  { code: "1000", name: "Assets", type: "asset", children: [
    { code: "1100", name: "Current Assets", type: "currentAsset", children: [
      { code: "1110", name: "Cash on Hand", type: "currentAsset", defaultFor: "cash" },
      { code: "1120", name: "Bank Accounts", type: "currentAsset", defaultFor: "bank" },
      { code: "1130", name: "Accounts Receivable", type: "currentAsset", defaultFor: "accountsReceivable" },
      { code: "1140", name: "Employee Advances", type: "currentAsset", defaultFor: "employeeAdvances" },
      { code: "1150", name: "Employee Loans Receivable", type: "currentAsset", defaultFor: "employeeLoans" },
      { code: "1160", name: "Prepaid Expenses", type: "currentAsset" },
      { code: "1170", name: "Recoverable Tax", type: "currentAsset", defaultFor: "purchaseTaxReceivable" },
      { code: "1180", name: "Inventory", type: "currentAsset" },
    ] },
    { code: "1200", name: "Fixed Assets", type: "fixedAsset", children: [
      { code: "1210", name: "Equipment", type: "fixedAsset" },
      { code: "1220", name: "Furniture and Fixtures", type: "fixedAsset" },
      { code: "1230", name: "Vehicles", type: "fixedAsset" },
      { code: "1240", name: "Accumulated Depreciation", type: "fixedAsset" },
    ] },
  ] },

  { code: "2000", name: "Liabilities", type: "liability", children: [
    { code: "2100", name: "Current Liabilities", type: "currentLiability", children: [
      { code: "2110", name: "Accounts Payable", type: "currentLiability", defaultFor: "accountsPayable" },
      { code: "2120", name: "Salaries Payable", type: "currentLiability", defaultFor: "salaryPayable" },
      { code: "2130", name: "Payroll Tax Payable", type: "currentLiability", defaultFor: "taxPayable" },
      { code: "2140", name: "Sales Tax Payable", type: "currentLiability", defaultFor: "salesTaxPayable" },
      { code: "2150", name: "Accrued Expenses", type: "currentLiability" },
      { code: "2160", name: "Employee Deductions Payable", type: "currentLiability" },
    ] },
    { code: "2200", name: "Long-term Liabilities", type: "longTermLiability", children: [
      { code: "2210", name: "Long-term Loans", type: "longTermLiability" },
    ] },
  ] },

  { code: "3000", name: "Equity", type: "equity", children: [
    { code: "3100", name: "Capital", type: "equity" },
    { code: "3200", name: "Retained Earnings", type: "equity", defaultFor: "retainedEarnings" },
    { code: "3300", name: "Opening Balance Equity", type: "equity", defaultFor: "openingBalanceEquity" },
    { code: "3400", name: "Drawings", type: "equity" },
  ] },

  { code: "4000", name: "Revenue", type: "revenue", children: [
    { code: "4100", name: "Sales Revenue", type: "revenue", defaultFor: "salesRevenue" },
    { code: "4200", name: "Service Revenue", type: "revenue" },
    { code: "4900", name: "Other Revenue", type: "otherRevenue" },
  ] },

  { code: "5000", name: "Cost of Sales", type: "costOfSales", children: [
    { code: "5100", name: "Direct Materials", type: "costOfSales" },
    { code: "5200", name: "Direct Labour", type: "costOfSales" },
  ] },

  { code: "6000", name: "Operating Expenses", type: "operatingExpense", children: [
    { code: "6100", name: "Salaries and Wages", type: "operatingExpense", defaultFor: "salaryExpense" },
    { code: "6110", name: "Allowances", type: "operatingExpense", defaultFor: "allowanceExpense" },
    { code: "6120", name: "Overtime", type: "operatingExpense", defaultFor: "overtimeExpense" },
    { code: "6130", name: "Bonuses and Incentives", type: "operatingExpense" },
    { code: "6140", name: "Employee Benefits", type: "operatingExpense" },
    { code: "6200", name: "Rent", type: "operatingExpense" },
    { code: "6210", name: "Utilities", type: "operatingExpense" },
    { code: "6220", name: "Maintenance", type: "operatingExpense" },
    { code: "6230", name: "Transportation", type: "operatingExpense" },
    { code: "6240", name: "Office Supplies", type: "operatingExpense" },
    { code: "6250", name: "Marketing and Advertising", type: "operatingExpense" },
    { code: "6260", name: "Professional Fees", type: "operatingExpense" },
    { code: "6270", name: "Communication", type: "operatingExpense" },
    { code: "6280", name: "Insurance", type: "operatingExpense" },
    { code: "6290", name: "Depreciation", type: "operatingExpense" },
  ] },

  { code: "7000", name: "Other Expenses", type: "otherExpense", children: [
    { code: "7100", name: "Bank Charges", type: "otherExpense" },
    { code: "7200", name: "Foreign Exchange Gain or Loss", type: "otherExpense", defaultFor: "exchangeGainLoss" },
    { code: "7300", name: "Rounding Differences", type: "otherExpense", defaultFor: "roundingDifference" },
    { code: "7900", name: "Other Expenses", type: "otherExpense" },
  ] },
];

/**
 * Creates the template for `companyId`.
 *
 * Returns the created accounts and the `{defaultKey: accountId}` map the
 * caller can store on the settings.
 */
const install = async (companyId, actorId) => {
  const created = [];
  const defaults = {};

  const walk = async (nodes, parent) => {
    for (const node of nodes) {
      const hasChildren = Array.isArray(node.children) && node.children.length > 0;

      const account = await ChartOfAccount.create({
        companyId,
        code: node.code,
        name: node.name,
        description: "",
        parentId: parent ? parent._id : null,
        path: parent ? [...parent.path, parent._id] : [],
        depth: parent ? parent.depth + 1 : 0,
        type: node.type,
        normalBalance: normalBalanceOf(node.type),
        // A node with children in the template is a summary account from the
        // start, so the chart is never briefly in a state where both a parent
        // and its children are postable.
        isPostable: !hasChildren,
        isActive: true,
        isSystem: false,
        createdBy: actorId ? String(actorId) : null,
      });

      created.push(account);
      if (node.defaultFor) defaults[node.defaultFor] = String(account._id);

      if (hasChildren) await walk(node.children, account);
    }
  };

  await walk(TEMPLATE, null);

  return { accounts: created, defaults };
};

/** The `{defaultKey: accountId}` map for an already-installed chart. */
const defaultsFor = async (companyId) => {
  const wanted = [];
  const collect = (nodes) => {
    for (const node of nodes) {
      if (node.defaultFor) wanted.push([node.code, node.defaultFor]);
      if (node.children) collect(node.children);
    }
  };
  collect(TEMPLATE);

  const accounts = await ChartOfAccount.find({
    companyId,
    code: { $in: wanted.map(([code]) => code) },
  }).select("_id code");

  const byCode = new Map(accounts.map((a) => [a.code, String(a._id)]));
  const defaults = {};
  for (const [code, key] of wanted) {
    const id = byCode.get(code);
    if (id) defaults[key] = id;
  }
  return defaults;
};

module.exports = { TEMPLATE, install, defaultsFor };
