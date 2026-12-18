# Lina Manufacturing — Stock Verification Cloud
## Complete Role-Based System User Manual & Operations Guide

> **Document Scope:** Complete End-to-End Operations Guide for **Desktop (PC)**, **Mobile Web (PWA)**, and **Android Mobile App (APK)**  
> **Roles Covered:** Floor Counter (`COUNTER`), Floor Executive (`EXECUTIVE`), Manager / Central Administrator (`MANAGER` / `ADMIN`)  
> **Security Notice:** This manual contains **no confidential account credentials, passwords, or private server keys**. Obtain your personal username and initial password/PIN directly from your Central Administrator or Floor Executive.

---

## Table of Contents

1. [System Overview & Access Platforms](#1-system-overview--access-platforms)
2. [Role Matrix & Feature Permissions](#2-role-matrix--feature-permissions)
3. [Getting Started: Sign In, Password Visibility & Security Policies](#3-getting-started-sign-in-password-visibility--security-policies)
4. [Device Interfaces: Desktop (PC) vs. Mobile & Tablet UI](#4-device-interfaces-desktop-pc-vs-mobile--tablet-ui)
5. [Floor Counter Guide (`COUNTER`)](#5-floor-counter-guide-counter)
6. [Floor Executive Guide (`EXECUTIVE`)](#6-floor-executive-guide-executive)
7. [Manager & Central Administrator Guide (`MANAGER` / `ADMIN`)](#7-manager--central-administrator-guide-manager--admin)
8. [Stock Bot (Offline & Cloud Database Assistant)](#8-stock-bot-offline--cloud-database-assistant)
9. [Excel / CSV Spreadsheet Upload & Multi-Batch Format Guide](#9-excel--csv-spreadsheet-upload--multi-batch-format-guide)
10. [Concurrent Counting Safety (Soft Hold System)](#10-concurrent-counting-safety-soft-hold-system)
11. [Troubleshooting & Quick Reference](#11-troubleshooting--quick-reference)

---

## 1. System Overview & Access Platforms

**Lina Stock Verification Cloud** is an enterprise pharmaceutical & warehouse inventory verification platform designed for physical cycle counts, batch-level tracking, expiry compliance monitoring, blind count enforcement, and reconciliation reporting.

You can access the system through three synchronized platforms:
- **Desktop Web Portal (PC / Laptop):** Full multi-column dashboard, reconciliation tables, spreadsheet import, and administration panels.
- **Mobile Progressive Web App (PWA):** Responsive smartphone layout with bottom thumb navigation; installable via **"Install as Web App (PWA)"**.
- **Native Android App (APK):** Dedicated Android app with offline local database resilience and camera barcode/QR scanning, downloadable from the Login screen via **"Download Mobile App (Android APK)"**.

```mermaid
flowchart TD
    Admin["Central Admin / Manager"] -->|"Creates Sessions & Uploads Master Sheet"| System["Lina Stock Verification Cloud"]
    Admin -->|"Sets Blind Mode & Bot Rules"| System
    Admin -->|"Provisions Users & Resets PINs"| Exec["Floor Executive"]
    Admin -->|"Provisions Users & Resets PINs"| Counter["Floor Counter"]
    Exec -->|"Monitors Zones, Edits Counts & Manages Counters"| System
    Counter -->|"Scans Barcodes, Records Physical Counts & Unlisted Stock"| System
    System -->|"Reconciliation, Audit Trail & 5-Sheet Excel Reports"| Admin
```

---

## 2. Role Matrix & Feature Permissions

The interface dynamically adapts to your signed-in role. **Unauthorized buttons, tabs, and sensitive figures are automatically hidden** to keep screens clean and enforce audit compliance.

| Feature / Portal Module | Floor Counter (`COUNTER`) | Floor Executive (`EXECUTIVE`) | Manager / Central Admin (`MANAGER` / `ADMIN`) |
| :--- | :---: | :---: | :---: |
| **Live Dashboard (Counted / Pending / Unlisted)** | Yes | Yes | Yes |
| **System Book Stock & Variance Figures** | Hidden *(Blind Policy)* | Controlled by Session Mode | Always Visible (`ADMIN` override enabled) |
| **Counter Scanning & Floor Checklist** | Yes | Yes | Yes |
| **Add Unlisted Floor Item** | Yes | Yes | Yes |
| **Delete Floor Items / Delete Entire Zone** | No | Yes *(Active/Open Sessions)* | Yes |
| **Reconciliation & Variances Tab** | No *(Hidden)* | Yes *(Book Qty hidden in Strict Blind)* | Yes *(Full Access)* |
| **Edit Physical Count Record** | No | Yes *(Book Stock locked)* | Yes *(Book Stock editable by Admin)* |
| **Upload Data Sheet / Replace Sheet** | No *(Hidden)* | Yes *(Smart Reconcile)* | Yes *(Full Control + Replace Sheet shortcuts)* |
| **Count Sessions Tab & Create / Lock Session** | No *(Hidden)* | Yes *(Create & Close/Lock)* | Yes *(Full Governance)* |
| **Session Blind Mode Control (`BLIND_COUNT` / `BLIND_ALL` / `OPEN_COUNT`)** | No | No | Yes *(Admin/Manager Exclusive)* |
| **Approve Executive Excel Report Export** | No | No | Yes *(Admin/Manager Exclusive)* |
| **Download 5-Sheet Excel / CSV Reports** | No *(Hidden)* | Only when Admin-approved | Always Permitted |
| **User Management Portal** | No *(Hidden)* | Manage `COUNTER` accounts only | Manage `EXECUTIVE` & `COUNTER` (`ADMIN` full) |
| **Bot Policies & Per-User Bot Toggle** | No | No | Yes (`ADMIN` Strict) |
| **Audit Trail & System Backup / Restore (`.json`)** | No *(Hidden)* | No *(Hidden)* | Yes (`ADMIN` Strict) |
| **Stock Bot (Inventory Lookup Assistant)** | If enabled by Admin *(Blind enforced)* | If enabled by Admin *(Blind enforced)* | Always Allowed |

---

## 3. Getting Started: Sign In, Password Visibility & Security Policies

### 3.1 Login Screen Interface

```text
+-------------------------------------------------------+
|                                        [ Dark Mode ]  |
|                      [ LINA LOGO ]                    |
|                Lina Stock Verification                |
|        Centralized inventory counting & audit ledger  |
|                                                       |
|  Username                                             |
|  [ Enter username                                   ] |
|                                                       |
|  Password / PIN                      Forgot password? |
|  [ Enter password                             (eye) ] |
|                                                       |
|  [              Sign In to System  ->               ] |
|  [      Download Mobile App (Android APK)           ] |
|  [         Install as Web App (PWA)                 ] |
|                                                       |
|  (i) Enterprise Security Policy Enforced              |
+-------------------------------------------------------+
```

### 3.2 Step-by-Step Sign In
1. Enter your assigned **Username** (usernames are case-insensitive for login matching, though matching exact capitalization is good practice).
2. Enter your **Password / 6-Digit PIN**.
3. **View / Hide Password (Eye Button):** Click the **Eye icon** inside the right side of any password field (Login, Create User, Reset PIN, and Session Deletion Authorization) to toggle between masked (`••••••`) and plain text before submitting.
4. Click **Sign In to System**.
5. **Theme Switch:** Click **Dark Mode** / **Light Mode** in the top-right corner of the login card (or top header after login) to match office lighting or warehouse low-light environments.

### 3.3 Password & Account Lockout Rules
* **Per-Username Brute-Force Lockout:** Entering an incorrect password **5 consecutive times** temporarily locks **that specific username** for **5 minutes (300 seconds)**. Other operators using the same shared tablet/PC can still log into their own accounts immediately without waiting.
* **Forgot Password?:** Click **Forgot password?** on the login screen to view recovery guidance. Password resets are strictly handled by authorized supervisors to preserve audit accountability:
  * **Floor Counters (`COUNTER`)** contact a **Floor Executive** or **Central Administrator**.
  * **Floor Executives (`EXECUTIVE`)** contact the **Central Administrator**.
* **Idle Session Protection:** For compliance, inactive sessions sign out automatically after prolonged inactivity.

---

## 4. Device Interfaces: Desktop (PC) vs. Mobile & Tablet UI

### 4.1 Desktop Top Header & Tab Bar
```text
+--------------------------------------------------------------------------------------+
| [Lina] Lina Manufacturing | (*) System Active                                        |
|   [Stock Bot]  [Backup System]**  [Dark Mode]  [User Profile]  [Sign Out]            |
+--------------------------------------------------------------------------------------+
| Tabs Row:                                                                            |
|   [Live Dashboard]  [Counter Scanning (N)]  [Reconciliation & Variances]*            |
|   [Upload Data Sheet]*  [Count Sessions]*  [User Management]*  [Audit Trail]**       |
+--------------------------------------------------------------------------------------+
  * Hidden automatically for Floor Counters     ** Visible strictly to Central Admin
```

### 4.2 Mobile Top Header, Bottom Navigation Bar & Side Drawer
On phones and narrow tablets (`<= 768px`), tabs move into a thumb-friendly bottom bar and slide-out menu:

```text
+---------------------------------------------------+
| [Lina] Lina Manufacturing              (*) [Moon] |  <- Padded below phone status bar
+---------------------------------------------------+
|  ACTIVE COUNTING SESSION Banner                   |
|  Session Selector & Role Actions                  |
|  (Page content scrolls smoothly)                  |
|                                                   |
|                                           [Bot]   |  <- Floating Stock Bot Launcher
+---------------------------------------------------+
|  [Dashboard]    ((Scan))    [Variances]*   [Menu] |  <- Mobile Bottom Bar
+---------------------------------------------------+
  * Variances tab appears only for Executive / Admin
```
* **Center Hero Button (`Scan`):** Jumps directly to **Counter Scanning** from anywhere in the mobile app.
* **Menu (`≡`):** Opens the **Mobile Navigation Drawer** containing your profile badge, all authorized views, **Stock Database Bot**, **Switch to Dark/Light Mode**, **Download Backup** (Admin only), and **Sign Out**.

---

## 5. Floor Counter Guide (`COUNTER`)

Floor Counters focus purely on fast, accurate physical counting without distractions from administrative controls or book-stock bias.

### 5.1 Live Dashboard (Counter View)
When signed in, **Counter Scanning** opens first by default, and **Live Dashboard** gives real-time personal & floor progress:
* **Active Session Selector (`Switch Session:`):** Switch between available count sessions if multiple counts are active.
* **4 Progress KPI Cards:**
  * **Overall Progress (%):** Completion bar and verified ratio (`X of Y items verified`).
  * **Counted Items:** Number of items verified on the floor.
  * **Pending Counts:** Number of items still awaiting verification.
  * **Unlisted Found Stock:** Extra items found on the floor that were not in the master sheet.
  * *(Note: `Matched Exactly`, `Discrepancies`, and the `Stock Quantity Reconciliation & Ledger Comparison` panel are automatically hidden in Blind mode to keep your workspace compact and unbiased.)*
* **Inventory Shelf-Life & Batch Expiry Analytics:** Displays Expired, Critical (`< 30 Days`), Warning (`31–90 Days`), and Healthy (`> 90 Days`) batch counts, risk distribution bar, and the **Immediate Expiry Watchlist** (showing your physical **Counted Qty** only when Book Stock is hidden).
* **Live Scanning Feed & Zone Breakdown:** Live feed of recent floor scans and completion percentage per warehouse zone.

### 5.2 Counter Scanning & Floor Checklist (`Counter Scanning` Tab)

#### Active Counting Session Banner (Top of View)
* Shows the active session title, session code, count mode badge (e.g., `BLIND COUNT (COUNTERS HIDDEN)`), status (`ACTIVE` or `CLOSED`), session dropdown switcher, and **Add Unlisted** button.
* If a session is **`Closed & Locked`**, a red notice appears at the top and counting inputs become **Read-Only**.

#### Step 1: Finding an Item to Count
You have **three fast ways** to select an item:
1. **Omni Search Bar:** In the **Session Master Inventory & Floor Checklist** toolbar, type any part of:
   * **SKU / Item Code** (e.g., `BC4` or `FG/CAP`)
   * **Item Description / Name** (e.g., `Beclovent` or `400`)
   * **Batch Code / Lot No** (e.g., `B4-0855` or just `855`)
   * **Location / Zone**, **Barcode**, or **UOM**
2. **Dropdown Filters:** Narrow the list by **Location / Zone** or **Status** (`All Statuses`, `Pending / Uncounted`, `Verified / Counted`, `Unlisted Found`).
3. **Barcode Tool / Camera Scanner:** Click **Barcode Tool** -> either scan with a handheld USB/Bluetooth scanner or click **Open Device Camera** to scan barcodes/QR codes using your phone or laptop webcam. *(On Mobile, tap the center blue **Scan** circle on the bottom bar to jump straight here.)*

#### Focused Selection Set (Optional)
* Tick the checkboxes next to items in your aisle or rack, then click **Show Selected Set (N)** to filter the checklist down strictly to your assigned items. Use **Select All** or **Clear** to reset checkboxes.

#### Step 2: Entering & Submitting Physical Count
Clicking any row (or scanning a barcode) opens the **Scanned Item Card**:

```text
+-----------------------------------------------------------------------+
| [ZONE: LINA - RELEASE LOCATION]                                   [X] |
| Beclovent 400 Capsules 10*10                 Total Counted So Far     |
| SKU: FG/CAP/CTN/BC4 | BATCH: B4-0855                  0               |
|                                                Not Counted Yet        |
|                                                  [Edit Total]         |
+-----------------------------------------------------------------------+
|              Count Quantity: [     Enter qty     ]                    |
|     [ + Add Quantity (+Qty) ]    [ Set as Total Count ]               |
+-----------------------------------------------------------------------+
```

* **`+ Add Quantity (+Qty)` (Green Button):** **Adds** your typed number to the existing total (ideal when counting pallet by pallet or box by box: e.g., enter `50`, submit, count next pallet `30`, submit -> Total becomes `80`).
* **`Set as Total Count` (Blue Button):** **Replaces** the total count with the exact number entered (ideal for correcting a mistake; you can also click **Edit Total** to load the current number into the box first).

### 5.3 Adding Unlisted Items Found on Floor
If you find physical stock that is not listed in the session checklist:
1. Click **+ Add Unlisted** (in the Active Session banner or Checklist header).
2. Fill in the **Add Unlisted Item** drawer:
   * **SKU / Item Code \***
   * **Item Description / Name \***
   * **Barcode / QR String** *(optional; defaults to SKU if left blank)*
   * **Zone / Bin Location \***
   * **Batch Code / Lot Number** *(optional)*
   * **Initial Counted Qty \*** *(must be `>= 1`)*
   * **UOM (Unit of Measure) \*** (`PCS`, `BOX`, `PACK`, `KG`, `G`, `LTR`, `ML`, `ROLL`, `MTR`, `BAG`, `DRUM`, `CAN`, `BTL`, `SET`, `TUBE`, `PALLET`)
3. Click **Save & Broadcast to All**. Book Stock is set to `0` and the item is flagged as **UNLISTED FOUND** for Executive/Admin review.

---

## 6. Floor Executive Guide (`EXECUTIVE`)

Floor Executives supervise floor operations, reconcile variances (when session rules permit), upload inventory sheets, manage count sessions, and provision Counter accounts.

### 6.1 Additional Navigation Available to Executives
In addition to **Live Dashboard** and **Counter Scanning**, Executives have access to:
* **Reconciliation & Variances**
* **Upload Data Sheet**
* **Count Sessions**
* **User Management** *(Counter accounts only)*

### 6.2 Blind Count Visibility Rules for Executives
Your ability to see **System Book Qty** and **Variances** depends on the session's **Count Mode** set by the Administrator:
* **Blind Count (`BLIND_COUNT`):** Counters are hidden, **Executives can view System Qty & Variances**.
* **Strict Blind (`BLIND_ALL`):** System Qty and Variances are **strictly masked** for **both Counters and Executives** (`Hidden (Blind Audit)` / `Locked (Blind Audit)`).
* **Open Count (`OPEN_COUNT`):** System Qty and Variances are visible to Executives and Managers.

### 6.3 Counter Scanning — Executive Floor Controls
In **Counter Scanning**, Executives additionally see:
* **Delete Selected (N):** After checking rows in the table, permanently removes selected items from the active session.
* **Delete Entire Zone:** Opens a modal to select a Warehouse Zone and delete all items belonging to that zone in the current session.

### 6.4 Reconciliation & Variances Portal
1. Select the **Reconciliation & Variances** tab.
2. **Filter Controls:**
   * **Session Dropdown:** Choose a specific session or **All Sessions (Global Consolidated Reconciliation)** to inspect items across all sessions together.
   * **Search Input:** Search by SKU, Barcode, Item Name, Batch Code, Session Code, Zone, or UOM.
   * **Status Filter:** Filter by `All Master Items`, `Discrepancies Only (!)`, `Matched Exactly`, `Uncounted Items`, or `Unlisted Floor Items`.
3. **Editing Physical Counts (`Edit` Button):**
   * Click **Edit** on any row to open the **Edit Count Record** drawer.
   * You can adjust **Physical Counted Qty**, **Batch Code / Lot Number**, **Zone / Location**, and **Adjustment / Recount Notes**.
   * **Security Enforcement:** The **Book Stock (System Qty)** field is marked **`LOCKED (ADMIN ONLY)`** and cannot be altered by Executives.
4. **Exporting Reports (`Export CSV` / `Export Excel`):**
   * Export buttons appear **only when the Central Admin has enabled Executive Report Approval (`Exec. Export: ON`)** for the selected session.

### 6.5 Count Sessions & Upload Data Sheet
* **Count Sessions Tab:** View session progress, switch to any session (`Select & Count`), create a new session (`+ Create Session`), or **Lock / Reopen** a session.
* **Upload Data Sheet Tab:** Upload `.xlsx`, `.xls`, or `.csv` master sheets, preview parsed rows, remove unwanted rows/zones from the preview, or activate a new session from a sheet (see [Section 9](#9-excel--csv-spreadsheet-upload--multi-batch-format-guide)).

### 6.6 User Management (`COUNTER` Accounts Only)
In **User Management**, Floor Executives can:
* **Create New User:** Provision new **Floor Counter (`COUNTER`)** accounts (Role selector is locked to `COUNTER`).
* **Edit / Deactivate / Reactivate:** Modify Counter details or soft-deactivate a Counter *(preserves all historical scan logs)*.
* **Reset PIN:** Issue a new Password or **Generate 6-Digit PIN** for Counter accounts, then copy credentials via the **Credentials Issued** confirmation dialog.
* *(Protected Administrator and fellow Executive accounts cannot be modified or deactivated by an Executive.)*

---

## 7. Manager & Central Administrator Guide (`MANAGER` / `ADMIN`)

Administrators and Managers hold full operational and governance authority across sessions, blind policies, sheet replacements, user permissions, chatbot rules, audit logs, and system backups.

### 7.1 Session Visibility & Approval Controls (`Count Sessions` & Active Banner)
From the **Active Counting Session Banner** or **Count Sessions** table, Admins/Managers control:
1. **Visibility / Blind Mode (`Blind: Counters` / `Blind: Strict` / `Blind: Off`):**
   Opens the **Visibility & Access Governance** modal with three selectable cards:
   * **Blind Count (Counters Hidden):** Best for standard floor counts; Executives still see book stock.
   * **Strict Blind (Counters & Sup Hidden):** Hides System Qty and Variances from both Counters and Executives (`ADMIN` / `MANAGER` retain full visibility).
   * **Open Count (Visible):** Displays System Qty across open monitoring views.
2. **Replace Sheet:** Opens the **Upload Data Sheet** view pre-targeted to the chosen session and triggers **Smart Sheet Replacement & Reconciliation** when the file is committed.
3. **Exec. Export ON / OFF:** Toggles whether Floor Executives are allowed to download Excel/CSV audit reports for that specific session.
4. **Close & Lock / Reopen:** Locks a session so floor counters can no longer submit or edit counts; can be reopened anytime.
5. **Delete Session (Central Admin Authorization):** Selecting **Delete** opens a password-protected confirmation modal requiring the Administrator's password to prevent accidental session deletion.

### 7.2 5-Sheet Executive Excel Audit Report (`Download Excel` / `Export Excel`)
Admins (and approved Executives) can export a multi-sheet `.xlsx` audit workbook containing:
1. **Executive Summary:** Session KPIs, total book vs. counted units, variance overview, and operator productivity breakdown.
2. **Complete Master Audit:** Every SKU, Batch, Zone, System Qty, Physical Counted, Variance, Status, Last Counter, Timestamp, and Notes.
3. **Discrepancies & Variances:** Focused sheet listing shortages, surpluses, and unlisted items requiring investigation.
4. **Zone Performance:** Item completion, unit variances, and accuracy % grouped by warehouse zone.
5. **Batch & Shelf-Life Expiry Watch:** Pharmaceutical FEFO priority listing with days-remaining status (`EXPIRED`, `CRITICAL`, `WARNING`, `HEALTHY`).

### 7.3 Edit Book Stock (`Edit Count Record` Drawer)
Only **Central Admin** can edit the **Book Stock (System Qty)** field inside **Reconciliation & Variances -> Edit** (badge displays **`ADMIN PERMITTED`**). All changes are permanently logged to the Audit Trail.

### 7.4 Chatbot Governance (`Bot Policies` & Per-User Access — `ADMIN` Strict)
1. Click **Bot Policies** (or **Configure Chatbot Permissions**) in **User Management**, or **Access Rules** in the **Stock Bot** header:
   * **Allowed System Roles:** Enable or disable Stock Bot access for `MANAGER`, `EXECUTIVE`, and `COUNTER` (`ADMIN` is always enabled).
   * **Data Security Rules:** Control **Allow System Book Quantity Retrieval**, **Enforce Session Blind Count Rules**, **Allow Variance Calculations**, and **Allow Multi-Session Historical Queries**.
2. **Per-User Bot Access Toggle:** Directly inside the **User Management** table (`Bot Access` column), click **Enabled** / **Disabled** next to any non-Admin user to grant or revoke their individual chatbot access immediately.

### 7.5 Audit Trail & System Backup / Restore (`Audit Trail & Backup` Tab — `ADMIN` Strict)
* **Tamper-Evident Audit Ledger:** Tracks logins, failed logins, user provisioning, PIN resets, count entries, variance edits, sheet uploads, blind-mode changes, report downloads, and backups.
  * Filter by text search (`auditSearchInput`) or category pills: **All**, **Auth & Login**, **User Provisioning**, **Stock Counts**, **Sessions**, **Variances**, **Backups**.
  * Click **Export CSV** to download filtered audit history.
* **Enterprise System Backup & Disaster Recovery:**
  * **Download Full Backup (`.json`):** Exports a sanitized full snapshot of users (password hashes/salts stripped for safety), sessions, master items, scan logs, and audit trails. *(Also available quickly from the top header's **Backup System** button.)*
  * **Restore from Backup:** Restores a `.json` backup snapshot after confirmation.

---

## 8. Stock Bot (Offline & Cloud Database Assistant)

Stock Bot lets authorized operators query inventory instantly in natural English without leaving their current screen.

### 8.1 Opening Stock Bot
* **Desktop:** Click **Stock Bot** in the top header or the floating robot icon in the bottom-right corner.
* **Mobile:** Tap the floating robot icon above the bottom navigation bar, or open **Menu -> Stock Database Bot**.
* **Privacy:** Each user's chat conversation history is strictly isolated per user account and cleared from the display on sign-out.

### 8.2 Supported Queries & Features

| Query Type | Example You Can Type | How Stock Bot Responds |
| :--- | :--- | :--- |
| **Natural Greetings & Help** | `Hi`, `Good morning`, `Hello`, `What can you do?` | Greets you personally and displays clickable **Quick Queries** drawn from your real active inventory. |
| **Partial Item Name Search** | `beclo` or `paracetamol` | Lists all matching items (e.g., *Beclovent 200*, *Beclovent 400*) so you can pick the exact one. |
| **Partial Batch / Lot Search** | `80` or `B4-00` | Finds every item across sessions whose Batch Code contains that number/code. |
| **Live Autocomplete Dropdown** | Type 2+ characters (e.g. `fl`) | Pops up clickable SKU + Batch suggestions directly above the texting box. |
| **Natural Count Questions** | `What is the count of Beclovent?` | Displays **Physical Counted Qty**; shows **System Book Qty** & **Variance** *only* if your role and session Blind rules allow it (otherwise displays masked lock badge). |
| **Multi-Batch Item Selection** | Selecting an item with `> 1` batches | Lists each batch individually (`Batch #1`, `Batch #2`, ...) so you can click **Inspect Batch** for batch-specific details. |
| **Self-Understanding Follow-Up** | `1`, `first one`, `2`, `second` | Remembers your previous search list and opens the item corresponding to the number you typed. |
| **Cross-Session Comparison** | `Compare sessions for Beclovent` or click **Compare Across Sessions** | Prompts you to select **Old Session** vs **New Session** (or compares automatically when 2 sessions exist) and renders a batch-by-batch count delta card! |

---

## 9. Excel / CSV Spreadsheet Upload & Multi-Batch Format Guide

Only **Administrators**, **Managers**, and **Floor Executives** can upload inventory sheets in **Upload Data Sheet**.

### 9.1 Supported Formats & Official Template
Click **Download Excel Template** on the **Upload Data Sheet** page to download `Lina_Standard_Inventory_Template.xlsx`.

Both the **Standard 8-Column Format** and **Legacy 6-Column Format** (as well as common ERP `.xlsx`, `.xls`, and `.csv` exports up to **25 MB / 50,000 items**) are accepted:

| Column | Required? | Recognized Header Names (Examples) | Notes / Behavior |
| :--- | :---: | :--- | :--- |
| **SKU** | **Mandatory** | `SKU`, `Item Code`, `Material Code`, `Product Code`, `Stock Code`, `Part No`, `Item No` | Cannot be blank; rows with empty SKU are skipped. *(Columns named `Batch Code` or `Bar Code` are automatically excluded from matching SKU.)* |
| **Item Name** | **Mandatory** | `Item Name`, `Description`, `Item Description`, `Material Description`, `Product`, `Title` | Displays as primary item description. |
| **System Qty** | **Mandatory** | `System Qty`, `Book Qty`, `Book Stock`, `Expected Qty`, `System Stock`, `SOH`, `Closing Stock`, `Qty`, `Quantity` | Numeric book stock expected (`0` to `10,000,000`). |
| **Barcode** | Optional | `Barcode`, `UPC`, `EAN`, `GTIN`, `Serial`, `QR Code` | Defaults to SKU if omitted. |
| **Batch / Lot No** | Optional | `Batch / Lot No`, `Batch Code`, `Batch No`, `Batch`, `Lot No`, `Lot Number` | Enables multi-batch tracking per SKU and batch omni-search. |
| **Zone / Location** | Optional | `Zone / Location`, `Zone`, `Location`, `Warehouse`, `Store`, `Bin`, `Rack`, `Aisle` | Defaults to `General` if omitted. |
| **UOM** | Optional | `UOM`, `Unit`, `Unit of Measure`, `Measure`, `Packing` | Defaults to `PCS` if omitted. |
| **Expiry Date** | Optional | `Expiry Date`, `Exp Date`, `Expiration Date`, `Best Before`, `Shelf Life` | Supports `YYYY-MM-DD`, text dates, **and** native numeric Excel dates (auto-converted to `YYYY-MM-DD`). |

> **Smart Header Detection:** If your ERP export has company title banners or blank spacer rows above the column headers, the uploader automatically scans the top **15 rows** to locate the true header row.

### 9.2 Reviewing Preview & Smart Sheet Reconciliation
1. After selecting or dropping your file, inspect the **Spreadsheet Ready** preview table (shows Row, SKU, Item Name, Barcode, Batch / Lot No, Zone / Location, Book Stock, UOM, and Expiry Date).
2. *(Optional)* Use checkboxes + **Remove Selected** or **Remove Zone from Preview** to trim rows before committing.
3. Choose how to commit:
   * **Assign Counting Staff *(Optional)*:** By default, **Assign All Active Counters** is checked so every active Counter can join the session. Uncheck it to pick **one or more specific Counters** (search by name/username). Executives, Managers, and Admins always see every session, and one Counter can belong to multiple sessions simultaneously. You can also reassign staff on any ongoing session anytime using the **Staff** button in the **Active Session Banner** or **Count Sessions** table.
   * **Activate as Active Session:** Creates a brand-new counting session using the **Session Name**, **Count Mode** (`Blind Count`, `Strict Blind`, or `Open Count`), and **Counting Staff** selection, and makes it active.
   * **Append to / Replace Active Session:** If the target session already contains items, the **Smart Sheet Replacement & Reconciliation** modal opens automatically:
     * Shows counts of **Already Counted & Matched**, **Uncounted & Updated**, **New SKUs to Add**, and **Missing from New Sheet** (warning if any missing items were already counted on the floor!).
     * Matches items cleanly by **`SKU + Batch`** so multiple batches of the same SKU do not overwrite one another.
     * Lets you choose whether to **Preserve Existing Physical Counts** (recommended), **Add New Items**, and **Keep or Remove Missing Items**.

---

## 10. Concurrent Counting Safety (Soft Hold System)

When multiple floor operators count in the same session simultaneously:
* Opening an item in **Counter Scanning** automatically places a temporary **Soft Hold** on that item and broadcasts it across active operators.
* In the Floor Checklist, other operators see:
  * A yellow **`In Progress ([Operator Name])`** badge and **`Counting ([Operator Name])`** button on the row.
  * When you are counting the item yourself, it shows **`Counting by You`**.
* If an operator needs to take over an abandoned count, opening the held item displays a **Soft Hold Active · Counting in Progress** banner with a **Take Over Count** button to transfer the hold cleanly.
* Closing (`X`) the Scanned Item card or submitting a count releases the hold automatically.

---

## 11. Reconciliation & Blind Recount Workflow

Once floor counting concludes, Administrators and Managers can reconcile variances safely without altering original first counts:

1. **Freeze First Count & Auto-Generate Cases:** Click **Start Reconciliation** in the **Session Banner** or **Reconciliation & Variances** worklist. Original first-count quantities, counter names, and timestamps become read-only (`FIRST` snapshot in `count_entries`), and cases are automatically generated for **Shortage**, **Surplus**, **Uncounted**, and **Unlisted** items (matched SKUs do not create cases).
2. **Assign Recounts (Change or Additionally Assign Staff) & Per-Session Quantity Visibility:** Assign one or **multiple recounters** to the same variance item (individually, via **Bulk Assign Selected**, or **Assign by Zone**—choosing either *Change / Replace* or *Additionally Assign* to keep existing assignees). Selecting any user who performed the original first count displays a Segregation of Duties warning (Administrator override requires a written audit reason; non-Admins are blocked). Each assigned recounter submits their own independent recount without seeing another recounter's entry. By default, recounts run in **Strict Blind** mode; Executives, Managers, and Administrators can toggle **Show System & 1st Qty to Recounters** per session from the Worklist toolbar, Session Banner **More**, or **Count Sessions** action menu.
3. **Perform Recount (`My Recount Tasks`):** Tasks are grouped by counting session—open a session card to view full item details (SKU, Barcode, Batch, Location, UOM, Expiry, progress) and submit your assigned items. Unless the session's **Show System & 1st Qty to Recounters** toggle is enabled by an Executive/Admin, counters only see **SKU, Item Name, Batch, Zone/Location, UOM, Expiry Date, and Barcode**—never Book Qty, First Count Qty, or Variance (enforced server-side). Offline submissions are queued with unique `idempotency_key` IDs so syncing never duplicates recounts.
4. **Compare, Void Wrong Recounts, or Add 3rd (`FINAL`) Count:** Executives, Managers, and Admins inspect side-by-side comparisons and system suggestions (*never auto-closed*). Wrong recounts can be voided with a mandatory reason while staying visible in history, or a supervisor 3rd count (`FINAL`) can be logged.
5. **Close Case Decision & Reopen:** Closing requires **Variance Fixed (`Yes`/`No`)**, one of **12 Reason Codes**, **Final Accepted Qty** (stored separately from Book/First/Recount), and mandatory **Remarks** if Fixed=`No` or Reason=`Other`. Closed cases are read-only; only **Administrators** can reopen a case with a written reason.
6. **Session PDF, Recount-Aware Excel & Power BI Export:** Executives, Managers, and Admins can download a formatted **Session Details & Audit PDF Report** for each session (top header lists who counted, who recounted, who reviewed, start time, and finish time; detail table lists Item Code, Description, Batch, Location, System Qty, First Count, Recount when performed, and combined Remarks). The 6-sheet **Excel Audit Report** also automatically incorporates Recount quantities, Recounters, Final Accepted Qty, and reconciliation remarks when recounts were performed. Export the 22-column **Power BI Reconciliation Excel (`.xlsx`)** or **CSV** directly from the Worklist (closed cases export exact `Yes` or `No`; unclosed cases export `Pending`). Executives can export Excel when Admin approves `Exec. Export: ON` for that session. Sessions complete cleanly once all cases are closed (or via **Admin Force Complete** with a written reason).

---

## 12. Troubleshooting & Quick Reference

| Issue / Symptom | Cause & Solution |
| :--- | :--- |
| **"Account locked for N seconds"** at login | 5 wrong password attempts occurred for that specific username. Wait 5 minutes or ask your Floor Executive / Central Admin to reset the PIN. Other users can still log in normally on the same device. |
| **Screen shows old layout after an update** | Perform a hard reload (`Ctrl + Shift + R` on PC) or reopen the PWA/App. The Service Worker (`v10`) automatically cleans older caches on page load. |
| **System Qty / Variance says `Hidden (Blind)`** | Intentional Blind Count protection. Floor Counters (and Executives under `BLIND_ALL`) cannot view expected book quantities during active blind audits. |
| **Download Excel button is missing (Executive)** | Central Admin has not enabled `Exec. Export: ON` for that session under **Count Sessions**. |
| **"Invalid Spreadsheet Format" on upload** | Verify the file has columns matching **SKU / Item Code**, **Item Name / Description**, and **System / Book Qty** within the first 15 rows, or click **Download Official Template** directly in the error dialog. |
| **Mobile camera scanner won't open** | Grant **Camera Permission** when prompted by your browser or Android Settings (`HTTPS` is required in mobile browsers; localhost and the Android APK work natively). |
