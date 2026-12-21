package sh.rrvsh.pimobile;

import android.content.Context;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.zip.*;

/** Runs the APK's native executable. Only JS and data are unpacked. */
public final class RuntimeFiles {
    private static synchronized File install(Context context) throws IOException {
        File root = context.getNoBackupFilesDir();
        File runtime = new File(root, "runtime-" + new File(context.getApplicationInfo().sourceDir).lastModified());
        if (runtime.isDirectory()) return runtime;
        File pending = Files.createTempDirectory(root.toPath(), "install-").toFile();
        try (ZipInputStream zip = new ZipInputStream(new BufferedInputStream(context.getAssets().open("pi.zip")))) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                File dest = new File(pending, entry.getName());
                if (!dest.getCanonicalPath().startsWith(pending.getCanonicalPath()+"/")) throw new IOException("Bad archive");
                if (entry.isDirectory()) continue;
                dest.getParentFile().mkdirs();
                Files.copy(zip,dest.toPath());
            }
        }
        Files.move(pending.toPath(),runtime.toPath(),StandardCopyOption.ATOMIC_MOVE);
        return runtime;
    }

    public static Process start(Context context, File home, String[] options) throws IOException {
        File runtime = install(context);
        File workspace = new File(home,"workspace"); workspace.mkdirs();
        File config = new File(home,".pi/agent"); config.mkdirs();
        File settings = new File(config,"settings.json");
        if (!settings.exists()) Files.write(settings.toPath(),"{\"shellPath\":\"/system/bin/sh\",\"quietStartup\":true}".getBytes());
        String bin=context.getApplicationInfo().nativeLibraryDir;
        List<String> args = new ArrayList<>();
        args.add(bin+"/libpi.so");
        if (options.length==1 && "login".equals(options[0])) {
            args.add(new File(runtime,"login.mjs").getAbsolutePath());
            options=new String[0];
        } else args.addAll(Arrays.asList(new File(runtime,"node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js").getAbsolutePath(),"--mode","rpc","--no-extensions","--no-skills","--no-context-files","--no-approve"));
        args.addAll(Arrays.asList(options));
        ProcessBuilder pb = new ProcessBuilder(args).directory(workspace);
        Map<String,String> env=pb.environment();
        env.put("HOME",home.getAbsolutePath()); env.put("TMPDIR",context.getCacheDir().getAbsolutePath());
        env.put("PI_CODING_AGENT_DIR",config.getAbsolutePath()); env.put("SHELL","/system/bin/sh");
        env.put("PATH","/system/bin:/system/xbin"); env.put("PI_SKIP_VERSION_CHECK","1"); env.put("PI_OFFLINE","1");
        return pb.start();
    }
}
