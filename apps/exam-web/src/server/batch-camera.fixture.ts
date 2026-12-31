import { chromium, expect, type Page, webkit } from '@playwright/test';

// Both browser engines supply a simulated device through their native media stack.
export async function launchCameraBrowser(engine: string) {
    return engine === 'chrome'
        ? chromium.launch({executablePath:'/usr/bin/google-chrome',args:['--use-fake-device-for-media-stream']})
        : webkit.launch();
}

export async function openTestCamera(page: Page) {
    await page.context().grantPermissions(['camera']);
    await page.getByRole('button',{name:'连续拍摄'}).click();
    const camera=page.getByRole('dialog',{name:'连续拍摄'});
    await expect(camera.getByRole('button',{name:'拍一张'})).toBeEnabled();
    await camera.locator('video').evaluate((element:HTMLVideoElement)=>{
        if (!(element.srcObject instanceof MediaStream) || !element.srcObject.active) throw new Error('CAMERA_INACTIVE');
        Reflect.set(window,'testCameraStream',element.srcObject);
    });
    return camera;
}

export async function finishTestCamera(page:Page) {
    await page.getByRole('button',{name:'完成拍摄'}).click();
    await page.getByRole('dialog',{name:'连续拍摄'}).waitFor({state:'hidden'});
    await page.waitForFunction(()=> Reflect.get(window,'testCameraStream')?.active === false);
}
