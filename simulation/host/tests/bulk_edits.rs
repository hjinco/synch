//! Keep the same-size edit workload distinct from an empty-vault transfer.
use std::collections::BTreeMap;
use sync_simulation_host::{
    Config, Environment, Link, RemoteKind, Request, Simulation, admission, digest,
};

#[test]
fn offline_edits_cross_multiple_pages_without_serializing_independent_notes() {
    const COUNT: usize = 1217;
    let config = Config {
        environment: Environment {
            rtt_ms: 160.,
            links: vec![Link {
                after_ms: 0,
                upload: 20 << 20,
                download: 100 << 20,
                ..Default::default()
            }],
            stat_ms: 0.05,
            read_ms: 0.2,
            write_ms: 0.5,
            disk_bytes_per_second: 500 << 20,
            ..Default::default()
        },
        concurrency: 8,
        readers: 4,
        batch_size: 256,
        memory_mib: 256,
        file_rules: Default::default(),
    };
    let simulation = Simulation::new(config, RemoteKind::Memory).unwrap();
    let sender = simulation.join().unwrap();
    let path = |i| format!("notes/{:02}/{i:06}.md", i % 20);
    let note = |i, fill| {
        let mut body = format!("# File {i}\n").into_bytes();
        body.resize(1024, fill);
        body
    };
    sender.clock.run(async {
        for i in 0..COUNT {
            sender
                .seed_note(&path(i), note(i, b'x'), true)
                .await
                .unwrap();
        }
        sender.checkpoint().await.unwrap();
    });
    let receiver = simulation.replica(&sender).unwrap();
    let mut expected = BTreeMap::new();
    for i in 0..COUNT {
        let bytes = note(i, b'y');
        expected.insert(path(i), digest(&bytes));
        sender.vault.put(&path(i), bytes);
    }
    sender.clock.run(sender.scan()).unwrap();

    for (client, request) in [(&sender, Request::Push), (&receiver, Request::Pull)] {
        let upload = matches!(request, Request::Push);
        client.stats().take();
        client.budget.enable_metrics();
        client.clock.start();
        client.clock.run(client.transfer(request)).unwrap();
        let stats = client.stats().borrow();
        let requests = if upload {
            stats.upload_requests
        } else {
            stats.download_requests
        };
        assert_eq!(stats.completed.len(), COUNT);
        assert!(
            requests < COUNT / 10,
            "{requests} requests for {COUNT} edits"
        );
        if upload {
            assert!(stats.commits.len() < COUNT / 10);
        } else {
            // This host also counts the ID lookups within journal transactions.
            // Planning should only require one additional lookup per page.
            assert!(
                stats.id_read_calls <= stats.store_transactions + stats.page_requests,
                "{} ID reads, {} transactions, {} pages",
                stats.id_read_calls,
                stats.store_transactions,
                stats.page_requests
            );
        }
        drop(stats);
        admission::checked(client).unwrap();
        client.store.verify(&expected, (COUNT * 2) as u64).unwrap();
        assert_eq!(client.vault.files.borrow().len(), COUNT);
        for (name, hash) in &expected {
            assert_eq!(
                digest(&client.vault.file(name).unwrap().bytes),
                *hash,
                "{name}"
            );
        }
    }
}
