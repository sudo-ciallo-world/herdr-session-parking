// Loaded only by verify_omp_runtime.py into its disposable OMP process.
export default function (pi: any) {
  pi.on("input", () => ({ action: "handled" }));
}
