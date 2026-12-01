"""Run with Python Playwright and Chromium. All requests, cards and codes are local fixtures."""
import functools
import http.server
import json
import os
import pathlib
import shutil
import tempfile
import threading
from playwright.sync_api import sync_playwright, expect

SCHOOL = 'ST-HQ-11111111-1111-4111-8111-111111111111'
OTHER = 'ST-HQ-22222222-2222-4222-8222-222222222222'
TOKEN = 'stv1_' + 'a' * 64
ROOT = pathlib.Path(__file__).resolve().parents[1]


class Static(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def main():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Static, directory=ROOT))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = 'http://127.0.0.1:' + str(server.server_port)
    reader = origin + '/?role=READER&schoolId=' + SCHOOL
    pairing_key = 'schooltap.pilot.vehicle.v2.' + SCHOOL + '.BUS-01.credential'
    actions = []
    network = {'bind': 200, 'disconnect': 200, 'revoked': False, 'invites': 1}

    def request(route):
        msg = route.request.post_data_json
        action = msg['action']
        actions.append(action)
        status, data = 200, {}
        if action == 'current':
            assert route.request.headers['authorization'] == 'Bearer ' + TOKEN
            data = {'status':'ok','state':'idle'}
        elif action == 'activate_vehicle':
            assert msg['code'] == 'A6K9' and len(msg['deviceSecret']) == 43
            assert network['invites'] > 0, 'attempted to reuse a one-time invite'
            network['invites'] -= 1
            data = {'credential': TOKEN, 'school_id': SCHOOL, 'vehicle_id': 'BUS-01'}
        else:
            assert route.request.headers['authorization'] == 'Bearer ' + TOKEN
            status = network[action]
            if action == 'bind' and network['revoked']:
                status, data = 403, {'status': 'denied', 'code': 'vehicle_unlinked'}
            elif status != 200:
                data = {'status': 'unavailable'}
            elif action == 'bind':
                data = {'status': 'ok', 'school_id': SCHOOL, 'vehicle_id': 'BUS-01', 'school_name': 'A 학원'}
            elif action == 'disconnect':
                network['revoked'] = True
                data = {'status': 'ok'}
        route.fulfill(status=status, content_type='application/json', body=json.dumps(data),
                      headers={'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*'})

    def launch(engine, profile):
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        ctx = engine.chromium.launch_persistent_context(profile, executable_path=executable, headless=True)
        ctx.route('https://*/functions/v1/**', request)
        return ctx

    def connected(page):
        expect(page.locator('[data-controls]')).to_be_visible()
        expect(page.locator('form')).to_be_hidden()

    try:
        with tempfile.TemporaryDirectory() as profile, sync_playwright() as pw:
            ctx = launch(pw, profile)
            page = ctx.new_page()
            page.goto(origin + '/pilot-reader/index.html')
            page.goto(reader)
            network['bind'] = 503
            page.locator('#pilot-auth').fill('A6K9')
            page.get_by_role('button', name='차량 연결', exact=True).click()
            expect(page.locator('output')).to_contain_text('연결은 저장')
            expect(page.locator('form')).to_be_hidden()
            assert not page.evaluate("Object.values(localStorage).includes('A6K9')")
            network['bind'] = 200
            page.go_back()
            connected(page)  # same installation, generic entry after browser Back
            page.close()
            ctx.close()

            ctx = launch(pw, profile)
            page = ctx.new_page()
            network['bind'] = 403   # an unstructured gateway 403 cannot revoke a paired device
            page.goto(reader)
            expect(page.locator('output')).to_contain_text('연결은 저장')
            network['bind'] = 200
            page.locator('[data-resume]').click()
            connected(page)
            other = ctx.new_page()
            other.goto(reader.replace(SCHOOL, OTHER))
            expect(other.locator('form')).to_be_visible()
            peer = ctx.new_page()
            peer.goto(reader)
            connected(peer)
            network['disconnect'] = 503
            page.locator('[data-leave]').click()
            expect(page.locator('form')).to_be_visible()
            expect(peer.locator('form')).to_be_visible()
            ctx.close()

            network['disconnect'] = 200
            ctx = launch(pw, profile)
            page = ctx.new_page()
            page.goto(reader)
            expect(page.locator('form')).to_be_visible()
            page.wait_for_function("!Object.keys(localStorage).some(k=>k.includes('pendingUnlink.'))")
            assert network['revoked'] and actions.count('activate_vehicle') == 1
            # Even an old tab's session copy cannot undo an explicit disconnect.
            page.evaluate('([k,v]) => sessionStorage.setItem(k,v)', [pairing_key, TOKEN])
            page.reload()
            expect(page.locator('form')).to_be_visible()
            ctx.close()

            # An existing pre-update tab migrates, closes and then restores without a code.
            network['revoked'] = False
            with tempfile.TemporaryDirectory() as legacy:
                ctx = launch(pw, legacy)
                page = ctx.new_page()
                page.goto(reader)
                page.evaluate('([k,v]) => sessionStorage.setItem(k,v)', [pairing_key, TOKEN])
                page.reload()
                connected(page)
                assert page.evaluate('(k) => sessionStorage.getItem(k)', pairing_key) is None
                ctx.close()
                ctx = launch(pw, legacy)
                page = ctx.new_page()
                page.goto(reader)
                connected(page)
                network['revoked'] = True
                page.reload()
                expect(page.locator('form')).to_be_visible()
                expect(page.locator('output')).to_contain_text('새 차량 코드')
                ctx.close()
            assert actions.count('activate_vehicle') == 1
            print('PASS: single redemption, Back, browser restart, offline retry, school isolation, multi-tab unlink, legacy migration and server revocation')
    finally:
        server.shutdown()


if __name__ == '__main__':
    main()
