"""Check the admin app's first launch on the disposable Android CI emulator."""

from pathlib import Path
import re
import os
import subprocess
import time
import xml.etree.ElementTree as ET


NAMESPACE = 'kr.schooltap.admin'
PACKAGE = os.environ.get('SCHOOLTAP_ADMIN_TEST_PACKAGE', NAMESPACE)
SCREEN_FILE = '/data/local/tmp/schooltap-admin-screen.xml'


def adb(*args):
    result = subprocess.run(['adb', *args], text=True, capture_output=True, timeout=35)
    if result.returncode:
        raise RuntimeError(f'adb {args}: {result.stdout} {result.stderr}')
    return result.stdout


def find_control(predicate):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        adb('shell', 'uiautomator', 'dump', SCREEN_FILE)
        root = ET.fromstring(adb('exec-out', 'cat', SCREEN_FILE))
        # A newly booted emulator can display a Pixel Launcher ANR over the tested activity.
        nodes = list(root.iter('node'))
        if any(n.get('package') == 'android' and 'Pixel Launcher' in n.get('text', '') for n in nodes):
            close = next((n for n in nodes if n.get('text') == 'Close app'), None)
            if close is not None:
                tap(close)
                continue
        for node in nodes:
            if node.get('package') == PACKAGE and predicate(node):
                return node
        time.sleep(0.4)
    visible = [(node.get('package'), node.get('text'), node.get('content-desc'))
               for node in root.iter('node') if node.get('text') or node.get('content-desc')]
    focus = [line.strip() for line in adb('shell', 'dumpsys', 'window').splitlines()
             if 'mCurrentFocus' in line or 'mFocusedApp' in line]
    crash_log = adb('logcat', '-b', 'crash', '-d', '-t', '45')
    raise AssertionError(f'Expected control missing. Focus={focus} UI={visible} Crash={crash_log}')


def tap(node):
    left, top, right, bottom = map(int, re.findall(r'-?\d+', node.attrib['bounds']))
    assert left < right and top < bottom, 'Control is off-screen'
    adb('shell', 'input', 'tap', str((left + right) // 2), str((top + bottom) // 2))


def main():
    assert adb('shell', 'getprop', 'ro.kernel.qemu').strip() == '1', 'Expected CI emulator'
    apk, = Path('mobile/admin').rglob('outputs/apk/debug/*.apk')
    installed = adb('install', str(apk))
    assert 'Success' in installed, installed
    test_apk, = Path('mobile/admin').rglob('outputs/apk/androidTest/debug/*.apk')
    assert 'Success' in adb('install', '-t', str(test_apk))
    adb('shell', 'cmd', 'connectivity', 'airplane-mode', 'enable')
    adb('shell', 'svc', 'wifi', 'disable')
    adb('shell', 'svc', 'power', 'stayon', 'true')
    adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
    adb('shell', 'wm', 'dismiss-keyguard')
    def launch():
        result = adb('shell', 'am', 'start', '-W', '-n', PACKAGE + '/' + NAMESPACE + '.MainActivity')
        assert 'Status: ok' in result, result

    launch()

    def is_input(node):
        return node.get('class') == 'android.widget.EditText' and node.get('enabled') == 'true'

    def is_action(node):
        return (node.get('class') == 'android.widget.Button'
                and node.get('text', '').casefold() in {'connect', '관리자 연결'}
                and node.get('enabled') == 'true')

    find_control(lambda n: n.get('text') in {'Connect as an administrator', '관리자로 연결'})
    def legacy_button(node):
        return (node.get('class') == 'android.widget.Button' and
                node.get('text', '').casefold() in {'use the test academy', '테스트 학원 이용'})

    find_control(legacy_button)
    tap(find_control(is_input))
    adb('shell', 'input', 'text', 'invalid')
    tap(find_control(is_action))
    find_control(is_input)
    # EditText.setError uses an OS-managed popup. Verify the activity stays usable and
    # no administrative session survives a fresh launch instead of matching popup text.
    adb('shell', 'am', 'force-stop', PACKAGE)
    launch()
    find_control(is_action)
    find_control(is_input)
    for example in ('a6k9', 'ABCD-EFGH'):
        if len(example) > 4:
            tap(find_control(legacy_button))
            find_control(lambda n: n.get('text', '').casefold() in {'vehicle mode (web)', '차량 모드 열기 (웹)'})
        tap(find_control(is_input))
        adb('shell', 'input', 'text', example)
        tap(find_control(is_action))
        # Offline requests reaching the network error prove the code passed local validation.
        find_control(lambda n: n.get('text') in {
            'Could not confirm the server response. Check your connection and refresh.',
            '서버 응답을 확인하지 못했어요. 인터넷 연결을 확인한 뒤 새로고침해 주세요.',
        })
        adb('shell', 'am', 'force-stop', PACKAGE)
        launch()
    print('Four-character and older eight-character codes pass local validation.')
    result = adb('shell', 'am', 'instrument', '-w',
                 PACKAGE + '.test/' + NAMESPACE + '.DashboardSmoke')
    assert 'dashboard=passed' in result and 'INSTRUMENTATION_CODE: -1' in result, result
    print('Academy dashboard opens the roster, enrollment, keyring and ride screens.')


if __name__ == '__main__':
    main()
