package io.github.iiiamnuhb.proxiable

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.RadioGroup
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.os.LocaleListCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private val handler = Handler(Looper.getMainLooper())

    private lateinit var statusDot: View
    private lateinit var tvStatus: TextView
    private lateinit var tvStatusSub: TextView
    private lateinit var statsGrid: GridLayout
    private lateinit var tvServer: TextView
    private lateinit var tvDevice: TextView
    private lateinit var tvNetwork: TextView
    private lateinit var tvConns: TextView
    private lateinit var tvTraffic: TextView
    private lateinit var tvUptime: TextView
    private lateinit var btnToggle: MaterialButton
    private lateinit var tilCode: TextInputLayout
    private lateinit var etCode: TextInputEditText
    private lateinit var btnPaste: MaterialButton
    private lateinit var btnScan: MaterialButton
    private lateinit var rgMode: RadioGroup

    private val notifPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { refreshPermissions() }
    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { refreshPermissions() }
    private val scanner = registerForActivityResult(ScanContract()) { result ->
        result.contents?.let { etCode.setText(it) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        prefs = Prefs(this)

        val root = findViewById<View>(R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            val pad = (16 * resources.displayMetrics.density).toInt()
            v.setPadding(pad, pad + bars.top, pad, pad + bars.bottom)
            insets
        }

        statusDot = findViewById(R.id.statusDot)
        tvStatus = findViewById(R.id.tvStatus)
        tvStatusSub = findViewById(R.id.tvStatusSub)
        statsGrid = findViewById(R.id.statsGrid)
        tvServer = findViewById(R.id.tvServer)
        tvDevice = findViewById(R.id.tvDevice)
        tvNetwork = findViewById(R.id.tvNetwork)
        tvConns = findViewById(R.id.tvConns)
        tvTraffic = findViewById(R.id.tvTraffic)
        tvUptime = findViewById(R.id.tvUptime)
        btnToggle = findViewById(R.id.btnToggle)
        tilCode = findViewById(R.id.tilCode)
        etCode = findViewById(R.id.etCode)
        btnPaste = findViewById(R.id.btnPaste)
        btnScan = findViewById(R.id.btnScan)
        rgMode = findViewById(R.id.rgMode)

        findViewById<TextView>(R.id.tvFooter).text = getString(R.string.footer, BuildConfig.VERSION_NAME)
        findViewById<MaterialButton>(R.id.btnLang).setOnClickListener { toggleLanguage() }

        // --- connection code ---
        etCode.setText(prefs.code)
        validateCode()
        etCode.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun afterTextChanged(s: Editable?) {
                if (validateCode()) prefs.code = s.toString().trim()
            }
        })
        btnPaste.setOnClickListener {
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val text = cm.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
            if (!text.isNullOrBlank()) etCode.setText(text.trim())
        }
        btnScan.setOnClickListener {
            scanner.launch(
                ScanOptions()
                    .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setPrompt(getString(R.string.scan_prompt))
                    .setBeepEnabled(false)
                    .setOrientationLocked(true)
            )
        }

        // --- network mode ---
        rgMode.check(
            when (prefs.mode) {
                NetMode.MOBILE -> R.id.rbMobile
                NetMode.WIFI -> R.id.rbWifi
                NetMode.AUTO -> R.id.rbAuto
            }
        )
        rgMode.setOnCheckedChangeListener { _, id ->
            val m = when (id) {
                R.id.rbMobile -> NetMode.MOBILE
                R.id.rbWifi -> NetMode.WIFI
                else -> NetMode.AUTO
            }
            if (m != prefs.mode) {
                prefs.mode = m
                ProxyService.modeChanged(this)
            }
        }

        // --- permissions ---
        findViewById<MaterialButton>(R.id.btnNotif).setOnClickListener { requestNotifications() }
        findViewById<MaterialButton>(R.id.btnBattery).setOnClickListener { requestBatteryExemption() }
        findViewById<MaterialButton>(R.id.btnCamera).setOnClickListener { cameraPermission.launch(Manifest.permission.CAMERA) }
        findViewById<MaterialButton>(R.id.btnVendor).setOnClickListener { openVendorSettings() }
        findViewById<MaterialSwitch>(R.id.swAutostart).apply {
            isChecked = prefs.autostart
            setOnCheckedChangeListener { _, checked -> prefs.autostart = checked }
        }

        btnToggle.setOnClickListener { onToggle() }

        // the service was running before but got killed (e.g. by an aggressive OEM): bring it back
        if (prefs.wantRunning && ServiceState.phase == ServiceState.Phase.STOPPED && ConnectionCode.parse(prefs.code) != null) {
            ProxyService.start(this)
        }
    }

    override fun onResume() {
        super.onResume()
        refreshPermissions()
        handler.post(ticker)
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacks(ticker)
    }

    private val ticker = object : Runnable {
        override fun run() {
            renderState()
            handler.postDelayed(this, 1000)
        }
    }

    // ---------- actions ----------
    private fun onToggle() {
        if (ServiceState.phase != ServiceState.Phase.STOPPED) {
            prefs.wantRunning = false
            ProxyService.stop(this)
            ServiceState.phase = ServiceState.Phase.STOPPED
            renderState()
            return
        }
        if (!validateCode()) {
            tilCode.error = getString(R.string.err_bad_code)
            etCode.requestFocus()
            return
        }
        prefs.code = etCode.text.toString().trim()
        if (!notificationsGranted() || !batteryExempt()) {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.need_permissions_title)
                .setMessage(R.string.need_permissions_text)
                .setPositiveButton(R.string.continue_) { _, _ ->
                    if (!notificationsGranted()) requestNotifications()
                    else if (!batteryExempt()) requestBatteryExemption()
                    startService()
                }
                .setNegativeButton(R.string.later) { _, _ -> startService() }
                .show()
        } else startService()
    }

    private fun startService() {
        prefs.wantRunning = true
        ServiceState.phase = ServiceState.Phase.CONNECTING
        ServiceState.error = null
        ProxyService.start(this)
        renderState()
    }

    private fun toggleLanguage() {
        val current = AppCompatDelegate.getApplicationLocales().toLanguageTags()
            .ifEmpty { resources.configuration.locales[0].language }
        val next = if (current.startsWith("ru")) "en" else "ru"
        AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(next))
    }

    private fun validateCode(): Boolean {
        val text = etCode.text?.toString().orEmpty()
        val code = ConnectionCode.parse(text)
        when {
            text.isBlank() -> { tilCode.error = null; tilCode.helperText = null }
            code == null -> { tilCode.error = getString(R.string.err_bad_code) }
            else -> { tilCode.error = null; tilCode.helperText = getString(R.string.code_ok, code.display) }
        }
        return code != null
    }

    // ---------- permissions ----------
    private fun notificationsGranted(): Boolean =
        if (Build.VERSION.SDK_INT >= 33)
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        else NotificationManagerCompat.from(this).areNotificationsEnabled()

    private fun batteryExempt(): Boolean =
        (getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(packageName)

    private fun cameraGranted(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            shouldAskNotifDirectly()
        ) {
            notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            val i = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            safeStart(i) || safeStart(appDetailsIntent())
        }
    }

    private var notifAsked = false
    private fun shouldAskNotifDirectly(): Boolean {
        // after one denial Android may silently ignore requests; then open settings instead
        if (!notifAsked) { notifAsked = true; return true }
        return Build.VERSION.SDK_INT >= 33 && shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryExemption() {
        if (batteryExempt()) {
            safeStart(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            return
        }
        val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
        safeStart(i) || safeStart(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
    }

    private fun appDetailsIntent() =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))

    /** Opens the OEM autostart / background manager if known, otherwise the app details screen. */
    private fun openVendorSettings() {
        val candidates = listOf(
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity"),
            ComponentName("com.asus.mobilemanager", "com.asus.mobilemanager.autostart.AutoStartActivity"),
        )
        val manufacturer = Build.MANUFACTURER.lowercase()
        val relevant = candidates.filter { c ->
            val p = c.packageName
            when {
                manufacturer.contains("xiaomi") || manufacturer.contains("redmi") || manufacturer.contains("poco") -> p.contains("miui")
                manufacturer.contains("huawei") || manufacturer.contains("honor") -> p.contains("huawei")
                manufacturer.contains("oppo") || manufacturer.contains("realme") || manufacturer.contains("oneplus") ->
                    p.contains("coloros") || p.contains("oppo")
                manufacturer.contains("vivo") -> p.contains("vivo") || p.contains("iqoo")
                manufacturer.contains("samsung") -> p.contains("samsung")
                manufacturer.contains("asus") -> p.contains("asus")
                else -> false
            }
        }
        for (c in relevant) if (safeStart(Intent().setComponent(c))) return
        safeStart(appDetailsIntent())
    }

    private fun safeStart(i: Intent): Boolean = try {
        startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); true
    } catch (_: Exception) { false }

    private fun refreshPermissions() {
        setPerm(R.id.icNotif, R.id.btnNotif, notificationsGranted())
        setPerm(R.id.icBattery, R.id.btnBattery, batteryExempt())
        setPerm(R.id.icCamera, R.id.btnCamera, cameraGranted())
    }

    private fun setPerm(iconId: Int, btnId: Int, ok: Boolean) {
        val icon = findViewById<ImageView>(iconId)
        icon.setImageResource(if (ok) R.drawable.ic_ok else R.drawable.ic_warn)
        icon.imageTintList = ColorStateList.valueOf(ContextCompat.getColor(this, if (ok) R.color.accent else R.color.warn))
        findViewById<MaterialButton>(btnId).visibility = if (ok) View.GONE else View.VISIBLE
    }

    // ---------- rendering ----------
    private fun renderState() {
        val s = ServiceState
        val (title, color) = when (s.phase) {
            ServiceState.Phase.STOPPED -> R.string.st_stopped to R.color.idle
            ServiceState.Phase.WAITING_NETWORK -> R.string.st_waiting_network to R.color.warn
            ServiceState.Phase.CONNECTING -> R.string.st_connecting to R.color.warn
            ServiceState.Phase.CONNECTED -> R.string.st_connected to R.color.accent
            ServiceState.Phase.RETRYING -> R.string.st_retrying to R.color.warn
            ServiceState.Phase.ERROR -> R.string.st_error to R.color.danger
        }
        tvStatus.setText(title)
        ViewCompat.setBackgroundTintList(statusDot, ColorStateList.valueOf(ContextCompat.getColor(this, color)))

        tvStatusSub.text = when (s.phase) {
            ServiceState.Phase.STOPPED -> getString(R.string.st_sub_stopped)
            ServiceState.Phase.WAITING_NETWORK -> getString(
                when (prefs.mode) {
                    NetMode.MOBILE -> R.string.st_sub_waiting_mobile
                    NetMode.WIFI -> R.string.st_sub_waiting_wifi
                    NetMode.AUTO -> R.string.st_sub_waiting_auto
                }
            )
            ServiceState.Phase.CONNECTED -> getString(R.string.st_sub_connected, Ui.netName(this, s.network))
            ServiceState.Phase.RETRYING -> getString(
                R.string.st_sub_retry,
                ((s.retryAt - System.currentTimeMillis()) / 1000).coerceAtLeast(0).toInt(),
                s.error ?: ""
            )
            ServiceState.Phase.ERROR -> s.error ?: ""
            ServiceState.Phase.CONNECTING -> s.server ?: ""
        }

        val running = s.phase != ServiceState.Phase.STOPPED
        statsGrid.visibility = if (running) View.VISIBLE else View.GONE
        tvServer.text = s.server ?: "—"
        tvDevice.text = s.deviceName ?: "—"
        tvNetwork.text = Ui.netName(this, s.network)
        tvConns.text = s.connections.toString()
        // ↓ = downloaded from the internet for proxy clients (sent to the server), ↑ = uploaded
        tvTraffic.text = "${Ui.bytes(s.bytesOut)} / ${Ui.bytes(s.bytesIn)}"

        // the mode can be changed remotely from the panel
        val modeId = when (prefs.mode) {
            NetMode.MOBILE -> R.id.rbMobile
            NetMode.WIFI -> R.id.rbWifi
            NetMode.AUTO -> R.id.rbAuto
        }
        if (rgMode.checkedRadioButtonId != modeId) rgMode.check(modeId)
        tvUptime.text = if (s.connectedSince > 0) Ui.duration(this, System.currentTimeMillis() - s.connectedSince) else "—"

        btnToggle.setText(if (running) R.string.action_stop else R.string.action_start)
        btnToggle.backgroundTintList = ColorStateList.valueOf(
            ContextCompat.getColor(this, if (running) R.color.danger else R.color.accent)
        )
        btnToggle.setTextColor(ContextCompat.getColor(this, if (running) R.color.bg else R.color.accent_ink))

        etCode.isEnabled = !running
        btnPaste.isEnabled = !running
        btnScan.isEnabled = !running
        tilCode.placeholderText = if (running) getString(R.string.code_locked) else null
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    @Suppress("unused")
    private fun toast(res: Int) = Toast.makeText(this, res, Toast.LENGTH_SHORT).show()
}
