package com.cerberuzz91141.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class WidgetTickWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        if (!shouldTick(applicationContext)) {
            cancel(applicationContext)
            return Result.success()
        }
        SpayWidgetModule.updateAll(applicationContext)
        return Result.success()
    }

    companion object {
        private const val NAME = "spay_widget_tick"

        fun schedule(context: Context) {
            val work = PeriodicWorkRequest.Builder(WidgetTickWorker::class.java, 1, TimeUnit.HOURS)
                .setInitialDelay(1, TimeUnit.HOURS).build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, work)
        }

        fun cancel(context: Context) { WorkManager.getInstance(context).cancelUniqueWork(NAME) }

        /** Tick only while signed in and at least one Spay widget is on the home screen. */
        fun reconcile(context: Context) {
            runCatching { if (shouldTick(context)) schedule(context) else cancel(context) }
                .onFailure { Log.w("WidgetTickWorker", "Could not reconcile widget tick", it) }
        }

        private fun shouldTick(context: Context): Boolean {
            val data = context.getSharedPreferences("spay_widget_prefs", Context.MODE_PRIVATE)
                .getString("spay_widget_data", null) ?: return false
            val loggedIn = runCatching { JSONObject(data).optBoolean("isLoggedIn") }.getOrDefault(false)
            return loggedIn && SpayWidgetModule.hasPlacedWidgets(context)
        }
    }
}

class WidgetRefreshReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) { WidgetRefreshWorker.enqueue(context) }
}

class WidgetRefreshWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        val host = (applicationContext as? ReactApplication)?.reactHost ?: return Result.failure()
        val startup = host.start()
        if (!startup.waitForCompletion(30, TimeUnit.SECONDS) || startup.isFaulted() || startup.isCancelled()) return Result.failure()
        val reactContext = host.currentReactContext ?: return Result.failure()
        val tasks = HeadlessJsTaskContext.getInstance(reactContext)
        val done = CountDownLatch(1)
        var refreshTaskId = -1
        val listener = object : HeadlessJsTaskEventListener {
            override fun onHeadlessJsTaskStart(taskId: Int) = Unit
            override fun onHeadlessJsTaskFinish(taskId: Int) {
                if (taskId == refreshTaskId) done.countDown()
            }
        }
        val handler = Handler(Looper.getMainLooper())
        handler.post {
            if (!isStopped) {
                tasks.addTaskEventListener(listener)
                refreshTaskId = runCatching {
                    tasks.startTask(HeadlessJsTaskConfig("SpayWidgetRefresh", Arguments.createMap(), 20_000L, true))
                }.getOrDefault(-1)
                if (refreshTaskId < 0) done.countDown()
            }
        }
        return try {
            if (done.await(25, TimeUnit.SECONDS) && refreshTaskId >= 0) Result.success() else Result.failure()
        } finally {
            handler.post { tasks.removeTaskEventListener(listener) }
        }
    }

    companion object {
        private const val NAME = "spay_widget_refresh"

        fun enqueue(context: Context) {
            val work = OneTimeWorkRequest.Builder(WidgetRefreshWorker::class.java).build()
            WorkManager.getInstance(context).enqueueUniqueWork(NAME, ExistingWorkPolicy.KEEP, work)
        }

        fun cancel(context: Context) { WorkManager.getInstance(context).cancelUniqueWork(NAME) }
    }
}
