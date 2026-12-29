// stremio-dm: Linux QtWebEngine transparent-background fix.
//
// Stremio's legacy QtWebEngine shell renders libmpv behind a transparent
// WebEngineView. On some Mesa/QtWebEngine builds the view's backgroundColor is
// not propagated to the active renderer, so the web view paints opaque white
// over the embedded video (subtitles still show on top of the white surface).
//
// This preload hook intercepts QQmlApplicationEngine::load(qrc:/main.qml),
// reads Stremio's embedded QML, injects `layer.enabled: true` plus a small timer
// that re-applies backgroundColor=black -> transparent, and loads the patched
// copy from the user's cache. The upstream QML is not redistributed.
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <dlfcn.h>
#include <cstdio>
#include <QDir>
#include <QFile>
#include <QIODevice>
#include <QString>
#include <QUrl>
#include <QQmlApplicationEngine>

namespace {

QString cacheDir() {
  QString base = qEnvironmentVariable("XDG_CACHE_HOME");
  if (base.isEmpty()) base = QDir::homePath() + QLatin1String("/.cache");
  return base + QLatin1String("/stremio-dm/qml-shell");
}

void sdmLog(const QString& message) {
  QDir().mkpath(cacheDir());
  QFile log(cacheDir() + QLatin1String("/qtfix.log"));
  if (log.open(QIODevice::WriteOnly | QIODevice::Append | QIODevice::Text)) {
    log.write(message.toUtf8());
    log.write("\n");
  }
}

bool readResource(const QString& path, QByteArray* out) {
  QFile file(path);
  if (!file.open(QIODevice::ReadOnly)) return false;
  *out = file.readAll();
  return !out->isEmpty();
}

bool ensurePatchedQml(QString* outPath) {
  static bool attempted = false;
  static bool ok = false;
  static QString cachedPath;
  if (attempted) {
    if (ok) *outPath = cachedPath;
    return ok;
  }
  attempted = true;

  QByteArray qmlData;
  QByteArray autoData;
  if (!readResource(QStringLiteral("qrc:/main.qml"), &qmlData) &&
      !readResource(QStringLiteral(":/main.qml"), &qmlData)) {
    sdmLog(QStringLiteral("qtfix: could not read embedded main.qml"));
    return false;
  }
  if (!readResource(QStringLiteral("qrc:/autoupdater.js"), &autoData) &&
      !readResource(QStringLiteral(":/autoupdater.js"), &autoData)) {
    sdmLog(QStringLiteral("qtfix: could not read embedded autoupdater.js; leaving stock QML"));
    return false;
  }

  QString qml = QString::fromUtf8(qmlData);
  const QString marker = QStringLiteral("stremio-dm transparent WebEngine background workaround");
  if (!qml.contains(marker)) {
    int webIndex = qml.indexOf(QStringLiteral("WebEngineView {"));
    if (webIndex < 0) {
      sdmLog(QStringLiteral("qtfix: WebEngineView block not found; leaving stock QML"));
      return false;
    }
    int brace = qml.indexOf(QLatin1Char('{'), webIndex);
    if (brace < 0) {
      sdmLog(QStringLiteral("qtfix: WebEngineView opening brace not found"));
      return false;
    }
    const QString inject = QStringLiteral(
        "\n        // stremio-dm transparent WebEngine background workaround\n"
        "        layer.enabled: true\n"
        "        Timer {\n"
        "            interval: 1000\n"
        "            repeat: true\n"
        "            running: true\n"
        "            onTriggered: {\n"
        "                webView.backgroundColor = \"black\"\n"
        "                webView.backgroundColor = \"transparent\"\n"
        "            }\n"
        "        }\n");
    qml.insert(brace + 1, inject);
  }

  const QString dir = cacheDir();
  if (!QDir().mkpath(dir)) {
    sdmLog(QStringLiteral("qtfix: could not create cache directory ") + dir);
    return false;
  }
  const QString mainPath = dir + QLatin1String("/main.qml");
  const QString autoPath = dir + QLatin1String("/autoupdater.js");

  QFile mainOut(mainPath);
  if (!mainOut.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
    sdmLog(QStringLiteral("qtfix: could not write ") + mainPath);
    return false;
  }
  QByteArray patched = qml.toUtf8();
  mainOut.write(patched);
  mainOut.close();

  QFile autoOut(autoPath);
  if (!autoOut.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
    sdmLog(QStringLiteral("qtfix: could not write ") + autoPath);
    return false;
  }
  autoOut.write(autoData);
  autoOut.close();

  cachedPath = mainPath;
  ok = true;
  *outPath = cachedPath;
  sdmLog(QStringLiteral("qtfix: wrote patched QML to ") + cachedPath);
  return true;
}

}  // namespace

typedef void (*LoadFn)(QQmlApplicationEngine*, const QUrl&);

extern "C" void _ZN21QQmlApplicationEngine4loadERK4QUrl(QQmlApplicationEngine* self, const QUrl& url) {
  static LoadFn real = reinterpret_cast<LoadFn>(dlsym(RTLD_NEXT, "_ZN21QQmlApplicationEngine4loadERK4QUrl"));
  QUrl target = url;
  const QString u = url.toString();
  if (u == QLatin1String("qrc:/main.qml") || u == QLatin1String("qrc:///main.qml")) {
    QString patched;
    if (ensurePatchedQml(&patched)) target = QUrl::fromLocalFile(patched);
  }
  if (real) real(self, target);
}
