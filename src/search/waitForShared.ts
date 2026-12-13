/** A consumer can leave without aborting the shared discovery or index build. */
export function waitForShared<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return pending;
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(new Error('Search cancelled'));
		const finish = () => signal.removeEventListener('abort', abort);
		signal.addEventListener('abort', abort, { once: true });
		void pending.then(value => { finish(); resolve(value); }, (error: unknown) => {
			finish();
			reject(error instanceof Error ? error : new Error(String(error)));
		});
		if (signal.aborted) { finish(); abort(); }
	});
}
